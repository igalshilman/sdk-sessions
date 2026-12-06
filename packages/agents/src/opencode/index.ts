import type { Session } from '@opencode/core/session';
import { SessionEvent } from '@opencode/core/session/event';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { Effect, Queue, Stream } from 'effect';
import { type BootedHost, bootOpenCode, SpanTracker } from './host.ts';

const DATABASE_NAME = 'opencode';
const SESSION_ID = 'ses_main' as Session.ID;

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

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Effect tagged error discriminant
    '_tag' in error &&
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Effect tagged error discriminant
    error._tag === 'Session.NotFoundError'
  );
}

function textOf(message: SessionMessage.Assistant): string {
  return message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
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
  return reply ? textOf(reply) : '';
}

function awaitTurn(host: BootedHost, id: SessionMessage.ID, signal: AbortSignal, ended: AbortSignal): Promise<string> {
  const waitStop = new AbortController();
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(() => {});
  const onEnd = () => {
    waitStop.abort(ended.reason);
    aborted.reject(ended.reason);
  };
  const onSignal = () => {
    if (!(signal.reason instanceof restate.CancelledError)) {
      waitStop.abort(signal.reason);
      aborted.reject(signal.reason);
      return;
    }
    void (async () => {
      try {
        if (await host.run(host.session.interrupt(SESSION_ID))) return;
        waitStop.abort(signal.reason);
        aborted.reject(signal.reason);
      } catch (err) {
        waitStop.abort(err);
        aborted.reject(err);
      }
    })();
  };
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
        const all = yield* host.session.messages({ sessionID: SESSION_ID, order: 'asc' });
        const answer = extractAnswer(all, id);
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

async function ensureSession(host: BootedHost, options: OpenCodeOptions): Promise<void> {
  try {
    await host.run(host.session.get(SESSION_ID));
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await host.run(
      host.session.create({
        id: SESSION_ID,
        location: { directory: process.cwd() as never },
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
  const plugins = typeof options.plugins === 'function' ? options.plugins(ctx) : (options.plugins ?? []);
  return ctx.stoppable(async (signal) => {
    if (signal.aborted) throw signal.reason;
    const spans = new SpanTracker(ctx, signal);
    const host = await bootOpenCode(database(ctx.db, DATABASE_NAME), {
      config: options.config,
      plugins: [...plugins, spans.plugin()],
      fetch: options.fetch,
    });
    let failed = false;
    try {
      await host.sweep();
      await ensureSession(host, options);
      const existing = await host.run(host.session.message({ sessionID: SESSION_ID, messageID: id }));
      if (existing === undefined) {
        await host.run(
          host.session.prompt({ sessionID: SESSION_ID, id, text: message, delivery: 'queue', resume: true }),
        );
      }
      return await awaitTurn(host, id, signal, ctx.request.attemptCompletedSignal);
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      spans.close();
      await host.close().catch((err) => {
        if (!failed) throw err;
      });
    }
  });
}

/** Read the session's stored messages oldest first without resuming any cut-off turn; `[]` if never written. */
export async function messages(ctx: restate.SessionContext, options: OpenCodeOptions = {}): Promise<OpenCodeMessage[]> {
  const host = await bootOpenCode(database(ctx.db, DATABASE_NAME), {
    config: options.config,
    fetch: options.fetch,
  });
  let failed = false;
  try {
    return await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }));
  } catch (err) {
    if (isNotFound(err)) return [];
    failed = true;
    throw err;
  } finally {
    await host.close().catch((err) => {
      if (!failed) throw err;
    });
  }
}
