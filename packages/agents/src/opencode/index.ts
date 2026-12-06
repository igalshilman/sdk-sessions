import type { Bus } from '@opencode/core/bus';
import type { Session } from '@opencode/core/session';
import { SessionEvent } from '@opencode/core/session/event';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { Effect, Queue, Stream } from 'effect';
import { type BootedHost, type BootOptions, bootOpenCode } from './host.ts';
import { SpanTracker } from './spans.ts';

const DATABASE_NAME = 'opencode';
const SESSION_ID = 'ses_main' as Session.ID;
// Neutral POSIX root: workerd sets EnvironmentHost.unavailableLayer so no host filesystem is read,
// and Session.create stores this path instead of the process's working directory.
const SESSION_DIRECTORY = '/';

export type OpenCodeMessage = SessionMessage.Info;

export interface OpenCodeOptions {
  /** OpenCode's config (`opencode.json`), inline. */
  config?: Record<string, unknown>;
  /** The session's model. */
  model?: { providerID: string; id: string };
  /** The session's agent. */
  agent?: string;
  /** OpenCode plugins (models, tools, agents). A function receives the invocation's `ctx`. */
  plugins?: Plugin.Plugin[] | ((ctx: restate.SessionContext) => Plugin.Plugin[]);
  /** Fetch for OpenCode's HTTP requests, model requests included (default `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
}

export interface AskOptions {
  /** Message id (`msg_` + `requestId`). Default: `ctx.request.id`. */
  requestId?: string;
}

const isNotFound = (err: unknown) =>
  typeof err === 'object' && err !== null && Reflect.get(err, '_tag') === 'Session.NotFoundError';
const isInboxConflict = (err: unknown) =>
  typeof err === 'object' && err !== null && Reflect.get(err, '_tag') === 'Session.InboxConflictError';

/**
 * End a claimed-but-not-running turn in OpenCode's own terms: fail any in-flight tool parts and incomplete
 * assistant steps, publish `Execution.Interrupted` (`reason: 'user'`), and release the session claim atomically
 * without making any model request.
 */
async function interruptClaimed(host: BootedHost, id: SessionMessage.ID): Promise<void> {
  try {
    await host.run(host.session.cancelInbox({ sessionID: SESSION_ID, inboxID: id }));
  } catch (err) {
    if (!isNotFound(err) && !isInboxConflict(err)) throw err;
  }
  const suspended = await host.run(host.store.listSuspended());
  if (!suspended.includes(SESSION_ID)) return;
  const all = await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }));
  const events: Bus.PublishInput[] = [];
  for (const m of all) {
    if (m.type !== 'assistant' || m.time.completed !== undefined) continue;
    for (const part of m.content) {
      if (part.type !== 'tool') continue;
      if (part.state.status !== 'streaming' && part.state.status !== 'running') continue;
      events.push([
        SessionEvent.Tool.Failed,
        {
          sessionID: SESSION_ID,
          assistantMessageID: m.id,
          id: part.id,
          error: { type: 'aborted', message: `Tool execution interrupted: ${part.name}` },
          executed: part.executed === true,
        },
      ]);
    }
    events.push([
      SessionEvent.Step.Failed,
      { sessionID: SESSION_ID, assistantMessageID: m.id, error: { type: 'aborted', message: 'Step interrupted' } },
    ]);
  }
  events.push([
    SessionEvent.Execution.Interrupted,
    { sessionID: SESSION_ID, reason: 'user' },
    { commit: (seq) => host.store.release(SESSION_ID, seq) },
  ]);
  await host.run(host.bus.publishAll(events as [Bus.PublishInput, ...Bus.PublishInput[]]));
}

/** Read the answer for prompt `id` by position: up to the next user or idle message. */
function extractAnswer(all: readonly SessionMessage.Info[], id: string): string | undefined {
  const at = all.findIndex((m) => m.id === id);
  if (at < 0) return undefined;
  const after = all.slice(at + 1);
  const stop = after.findIndex((m) => m.type === 'user' || m.type === 'idle');
  if (stop < 0) return undefined;
  const boundary = after[stop]!;
  if (boundary.type === 'idle' && boundary.outcome !== 'succeeded') {
    throw new restate.TerminalError(`unanswered: ${boundary.outcome}`);
  }
  const reply = after.slice(0, stop).findLast((m): m is SessionMessage.Assistant => m.type === 'assistant');
  return reply ? reply.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') : '';
}

async function interruptOnCancel(
  host: BootedHost,
  id: SessionMessage.ID,
  signal: AbortSignal,
  stop: (reason: unknown) => void,
) {
  if (!(signal.reason instanceof restate.CancelledError)) return stop(signal.reason);
  try {
    if (!(await host.run(host.session.interrupt(SESSION_ID)))) {
      await interruptClaimed(host, id);
      stop(signal.reason);
    }
  } catch (err) {
    stop(err);
  }
}

function awaitTurn(host: BootedHost, id: SessionMessage.ID, signal: AbortSignal, ended: AbortSignal): Promise<string> {
  const waitStop = new AbortController();
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(() => {});
  const stop = (reason: unknown) => {
    waitStop.abort(reason);
    aborted.reject(reason);
  };
  const onEnd = () => stop(ended.reason);
  const onSignal = () => void interruptOnCancel(host, id, signal, stop);
  if (ended.aborted) onEnd();
  else ended.addEventListener('abort', onEnd, { once: true });
  if (signal.aborted) onSignal();
  else signal.addEventListener('abort', onSignal, { once: true });

  const effect = Effect.scoped(
    Effect.gen(function* () {
      const done = yield* Queue.unbounded<void>();
      yield* host.bus
        .subscribe([
          SessionEvent.Execution.Succeeded,
          SessionEvent.Execution.Failed,
          SessionEvent.Execution.Interrupted,
        ])
        .pipe(
          Stream.filter((e) => e.data.sessionID === SESSION_ID),
          Stream.runForEach(() => Queue.offer(done, undefined)),
          Effect.forkScoped,
        );
      for (;;) {
        yield* host.session.wait(SESSION_ID);
        if (ended.aborted) return yield* Effect.fail(ended.reason);
        if (signal.aborted) return yield* Effect.fail(signal.reason);
        const answer = extractAnswer(yield* host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), id);
        if (answer !== undefined) return answer;
        yield* Queue.take(done);
      }
    }),
  );

  return Promise.race([host.run(effect, { signal: waitStop.signal }), aborted.promise]).finally(() => {
    waitStop.abort();
    signal.removeEventListener('abort', onSignal);
    ended.removeEventListener('abort', onEnd);
  });
}

async function withHost<A>(
  ctx: restate.SessionContext,
  opts: BootOptions,
  fn: (host: BootedHost) => Promise<A>,
): Promise<A> {
  const host = await bootOpenCode(database(ctx.db, DATABASE_NAME), opts);
  let result: A;
  try {
    result = await fn(host);
  } catch (err) {
    await host.close().catch(() => {});
    throw err;
  }
  await host.close();
  return result;
}

async function ensureSession(host: BootedHost, options: OpenCodeOptions): Promise<void> {
  try {
    await host.run(host.session.get(SESSION_ID));
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await host.run(
      host.session.create({
        id: SESSION_ID,
        location: { directory: SESSION_DIRECTORY as never },
        ...(options.model && { model: options.model as never }),
        ...(options.agent && { agent: options.agent as never }),
      }),
    );
  }
}

/** Run one retry-safe OpenCode turn and return the text of its final reply. */
export async function ask(
  ctx: restate.SessionContext,
  options: OpenCodeOptions,
  message: string,
  askOptions?: AskOptions,
): Promise<string> {
  const id = `msg_${askOptions?.requestId ?? ctx.request.id}` as SessionMessage.ID;
  return ctx.stoppable(async (signal) => {
    if (signal.aborted) {
      if (signal.reason instanceof restate.CancelledError) {
        await withHost(ctx, { config: options.config, fetch: options.fetch }, (host) => interruptClaimed(host, id));
      }
      throw signal.reason;
    }
    const plugins = typeof options.plugins === 'function' ? options.plugins(ctx) : (options.plugins ?? []);
    const spans = new SpanTracker(ctx, signal);
    return withHost(
      ctx,
      { config: options.config, plugins: [...plugins, spans.plugin()], fetch: options.fetch, signal },
      async (host) => {
        try {
          if (signal.aborted) {
            if (signal.reason instanceof restate.CancelledError) await interruptClaimed(host, id);
            throw signal.reason;
          }
          await host.sweep();
          await ensureSession(host, options);
          if (signal.aborted) {
            if (signal.reason instanceof restate.CancelledError) {
              if (!(await host.run(host.session.interrupt(SESSION_ID)))) await interruptClaimed(host, id);
              else await host.run(host.session.wait(SESSION_ID));
            }
            throw signal.reason;
          }
          if ((await host.run(host.session.message({ sessionID: SESSION_ID, messageID: id }))) === undefined) {
            await host.run(
              host.session.prompt({ sessionID: SESSION_ID, id, text: message, delivery: 'queue', resume: true }),
            );
          }
          return await awaitTurn(host, id, signal, ctx.request.attemptCompletedSignal);
        } finally {
          spans.close();
        }
      },
    );
  });
}

/** Read the session's stored messages oldest first without resuming any cut-off turn; `[]` if never written. */
export async function messages(ctx: restate.SessionContext, options: OpenCodeOptions = {}): Promise<OpenCodeMessage[]> {
  return withHost(ctx, { config: options.config, fetch: options.fetch }, async (host) => {
    try {
      return await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }));
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
  });
}
