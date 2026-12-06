// The span `keptModels` shows for each model request (rule T-39), on a `Models`
// whose requests a test makes settle as it needs: when the span ends against a
// span around the request, a request whose promise the caller leaves
// unhandled, how much of an error the span carries, a request method that
// throws as it is called, and a stream its consumer abandons. The spans only
// observe: the caller gets what the request gives.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { createAssistantMessageEventStream, type AssistantMessage, type Models } from '@earendil-works/pi-ai';
import { keptModels } from '@restatedev/agents/pi';
import { say } from './fakes/pi.ts';
import { objectOf, type Span } from './attempt.ts';

const spanned = restate.sessionObject({ name: 'model_spans', handlers: {} });
const model = { provider: 'teller', id: 'teller' };
const NAME = 'model teller/teller';
const transcript = { messages: [] };

/** A `Models` whose methods are `methods`, the rest absent. */
const modelsOf = (methods: Record<string, (...args: unknown[]) => unknown>) => methods as unknown as Models;

/** A handler's attempt on the unit host, its spans and their starts and ends recorded. */
function attempt<T>(handler: (ctx: restate.SessionContext) => Promise<T>) {
  const spans: Span[] = [];
  const events: string[] = [];
  const result = objectOf(spanned, async () => undefined).run('inv1', handler, { spans, events }).result;
  return { spans, events, result };
}

/** A stream that delivers `start`, then `done` with `message` once `settle` is called; with no `settle`, never. */
function streamOf(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'start', partial: message });
  return { stream, settle: () => stream.push({ type: 'done', reason: 'stop', message }) };
}

/** A stream whose final event `final` the provider pushed before returning it: its result has settled. */
function settledStream(final: 'done' | 'aborted') {
  const { stream } = streamOf(say('hi'));
  if (final === 'done') stream.push({ type: 'done', reason: 'stop', message: say('hi') });
  else {
    const error = { ...say(''), stopReason: 'aborted' as const, errorMessage: 'the provider stopped' };
    stream.push({ type: 'error', reason: 'aborted', error });
  }
  return stream;
}

/** A request that rejects. */
const failing = () => Promise.reject(new Error('down'));

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** The reasons of the unhandled rejections `run` causes, with the process's own listeners set aside meanwhile. */
async function unhandledIn(run: () => Promise<void>): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const listener = (reason: unknown) => void reasons.push(reason);
  process.on('unhandledRejection', listener);
  try {
    await run();
    await tick(50);
  } finally {
    process.off('unhandledRejection', listener);
    for (const l of saved) process.on('unhandledRejection', l);
  }
  return reasons;
}

describe('keptModels: the span of a model request', () => {
  it('[T-39] a request inside a span of the caller that returns its promise: the request’s span ends before the caller’s', async () => {
    const models = modelsOf({ completeSimple: async () => say('hi') });
    const { events, result } = attempt((ctx) =>
      ctx.span('outer', () => keptModels(ctx, models).completeSimple(model as never, transcript)),
    );
    expect((await result).stopReason).toBe('stop');
    expect(events).toEqual(['start outer', `start ${NAME}`, `end ${NAME}`, 'end outer']);
  });

  it('[T-39] a stream inside a span of the caller that returns its result: the request’s span ends before the caller’s', async () => {
    const { stream, settle } = streamOf(say('hi'));
    const models = modelsOf({ streamSimple: () => stream });
    const { events, result } = attempt((ctx) =>
      ctx.span('outer', () => {
        const kept = keptModels(ctx, models).streamSimple(model as never, transcript);
        setTimeout(settle, 5);
        return kept.result();
      }),
    );
    expect((await result).stopReason).toBe('stop');
    expect(events).toEqual(['start outer', `start ${NAME}`, `end ${NAME}`, 'end outer']);
  });

  it('[T-39] a request that rejects, its promise neither awaited nor caught: the rejection is unhandled, as without the span', async () => {
    // Without the span: the request in its scope, as `keptModels` makes it.
    const without = await unhandledIn(async () => {
      await attempt(async (ctx) => {
        void ctx.stoppable(() => failing());
        await tick();
      }).result;
    });
    const reasons = await unhandledIn(async () => {
      await attempt(async (ctx) => {
        void keptModels(ctx, modelsOf({ completeSimple: failing })).completeSimple(model as never, transcript);
        await tick();
      }).result;
    });
    expect(without.map((r) => (r as Error).message)).toEqual(['down']);
    expect(reasons.map((r) => (r as Error).message)).toEqual(['down']);
  });

  it('[T-39] a request that rejects: its span ends with the error, bounded to 1000 characters', async () => {
    const long = `500 ${'z'.repeat(5000)}`;
    const models = modelsOf({ completeSimple: () => Promise.reject(new Error(long)) });
    const { spans, result } = attempt((ctx) =>
      keptModels(ctx, models)
        .completeSimple(model as never, transcript)
        .catch((error: unknown) => error),
    );
    expect(((await result) as Error).message).toBe(long);
    expect(spans).toEqual([{ name: NAME, failure: `${long.slice(0, 1000)}…` }]);
  });

  it('[T-39] a stream whose result rejects: its span ends with the error, bounded to 1000 characters', async () => {
    const long = `500 ${'w'.repeat(5000)}`;
    const { stream } = streamOf(say('hi'));
    const failed = Promise.reject(new Error(long));
    failed.catch(() => undefined);
    stream.result = () => failed;
    const models = modelsOf({ streamSimple: () => stream });
    const { spans, result } = attempt(async (ctx) => {
      keptModels(ctx, models).streamSimple(model as never, transcript);
      await tick();
    });
    await result;
    expect(spans).toEqual([{ name: NAME, failure: `${long.slice(0, 1000)}…` }]);
  });

  it.each([
    ['completeSimple', 'a request'],
    ['streamSimple', 'a stream'],
  ])(
    '[T-39] %s that throws as it is called: the caller gets the throw as without the span, and a span ends with the error',
    async (method) => {
      const models = modelsOf({
        [method]: () => {
          throw new Error('no such provider');
        },
      });
      const { spans, result } = attempt(async (ctx) => {
        try {
          const made = (keptModels(ctx, models) as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(
            model,
            transcript,
          );
          return await (made as Promise<unknown>).then(
            () => 'resolved',
            (error: unknown) => `rejected: ${(error as Error).message}`,
          );
        } catch (error) {
          return `threw: ${(error as Error).message}`;
        }
      });
      // Before the span: a request method's throw reaches the caller as a rejection (it runs in `ctx.stoppable`),
      // a stream method's as a throw.
      expect(await result).toBe(method === 'completeSimple' ? 'rejected: no such provider' : 'threw: no such provider');
      expect(spans).toEqual([{ name: NAME, failure: 'no such provider' }]);
    },
  );

  it('[T-39] a stream its consumer stops reading, whose result never settles: its span ends when the consumer stops', async () => {
    const { stream } = streamOf(say('hi'));
    const models = modelsOf({ streamSimple: () => stream });
    const { spans, events, result } = attempt(async (ctx) => {
      const kept = keptModels(ctx, models).streamSimple(model as never, transcript);
      for await (const event of kept) {
        expect(event.type).toBe('start');
        break;
      }
      await tick();
    });
    await result;
    expect(events).toEqual([`start ${NAME}`, `end ${NAME}`]);
    expect(spans).toEqual([{ name: NAME, failure: 'abandoned' }]);
  });

  it.each([['completeSimple'], ['streamSimple']])(
    '[T-39] %s that throws as it is called, inside a span of the caller that lets the throw through: the request’s span ends before the caller’s',
    async (method) => {
      const models = modelsOf({
        [method]: () => {
          throw new Error('no such provider');
        },
      });
      const { events, result } = attempt((ctx) =>
        ctx.span('outer', async () => {
          await (keptModels(ctx, models) as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(
            model,
            transcript,
          );
        }),
      );
      await expect(result).rejects.toThrow('no such provider');
      expect(events).toEqual(['start outer', `start ${NAME}`, `end ${NAME}`, 'end outer']);
    },
  );

  it.each([
    ['its aborted response', 'aborted', [{ name: NAME, failure: 'the provider stopped' }]],
    ['its response, the signal ignored', 'done', [{ name: NAME }]],
  ] as const)(
    '[T-39] a stream made with a signal already aborted, whose provider has already ended it: its span ends with %s',
    async (_, final, shown) => {
      const models = modelsOf({ streamSimple: () => settledStream(final) });
      const { spans, result } = attempt(async (ctx) => {
        keptModels(ctx, models).streamSimple(model as never, transcript, { signal: AbortSignal.abort() });
        await tick();
      });
      await result;
      expect(spans).toEqual(shown);
    },
  );

  it('[T-39] a stream whose result has settled, its consumer stopping at once: its span ends with the response, not as abandoned', async () => {
    const models = modelsOf({ streamSimple: () => settledStream('done') });
    const { spans, result } = attempt(async (ctx) => {
      const kept = keptModels(ctx, models).streamSimple(model as never, transcript);
      void kept[Symbol.asyncIterator]().return?.(undefined);
      await tick();
    });
    await result;
    expect(spans).toEqual([{ name: NAME }]);
  });

  it('[T-39] a stream whose result settles, the caller’s signal aborting in the same turn: its span ends with the response, not as aborted', async () => {
    const { stream } = streamOf(say('hi'));
    const models = modelsOf({ streamSimple: () => stream });
    const aborter = new AbortController();
    const { spans, result } = attempt(async (ctx) => {
      keptModels(ctx, models).streamSimple(model as never, transcript, { signal: aborter.signal });
      await tick(5);
      stream.push({ type: 'done', reason: 'stop', message: say('hi') });
      aborter.abort();
      await tick();
    });
    await result;
    expect(spans).toEqual([{ name: NAME }]);
  });
});
