// The rules of section 2 of `docs/semantics.md` that need the wire, against a
// real Restate server: attempts, keep-alive, the stop signal, cancellation,
// suspension and how an attempt ends. A title starts with the ids of the rules
// it shows (`[S-12]`). The handlers run in this process, so what they saw
// (`seen`) is read here; what Restate did is read from the attempt record.
//
// The server's inactivity timeout is 3 s, and the object declares the same,
// so its heartbeat interval is 1 s (S-9). "Longer than the timeout" is 4.5 s.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { locateScopes, openScope, type Scope } from '@restatedev/sessions/internal';
import {
  admin,
  attach,
  call,
  callees,
  causes,
  gate,
  held,
  invocationOf,
  isWaiting,
  open,
  outcomes,
  resolveAwakeable,
  send,
  serve,
  server,
  skip,
  until,
} from './restate.ts';

/** Longer than the server's inactivity timeout. */
const LONG_MS = 4_500;

/** What each invocation's handler saw, by key. */
const seen = new Map<string, Record<string, unknown>[]>();
const see = (key: string, what: Record<string, unknown>) => {
  const list = seen.get(key) ?? [];
  list.push(what);
  seen.set(key, list);
};
/** The scopes `scoped` opened, by key, as a framework's hooks keep them: a locator finds them. */
const located = new Map<string, Scope>();
locateScopes(() => (located.size === 1 ? [...located.values()][0] : undefined));

/** Keys whose handler reached the point where the test acts. */
const ready = new Set<string>();

/** How a step ended: `ok`, or the name of what it threw. */
async function said(step: () => unknown): Promise<string> {
  try {
    await step();
    return 'ok';
  } catch (error) {
    return (error as Error).name === 'Error' ? `Error: ${(error as Error).message}` : (error as Error).name;
  }
}

/** Resolves when `signal` aborts. */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

/** An error the `mapped` handler's `asTerminalError` maps to a TerminalError. */
class Mapped extends Error {}

/** A valid invocation id of no invocation: a cancel of it is issued, and does nothing. */
const NO_INVOCATION = 'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl';

const echo = (ctx: restate.SessionContext, input: unknown) =>
  ctx.rpc({ service: 'SemEcho', key: ctx.key, handler: 'echo', input });
/** A call the test answers (`held`); with `key`, idempotent. */
const slow = (ctx: restate.SessionContext, idempotencyKey?: string) =>
  ctx.rpc<string>({ service: 'SemSlow', key: ctx.key, handler: 'wait', input: null, idempotencyKey });

const sem = restate.sessionObject({
  name: 'Sem',
  schema: ['CREATE TABLE t (v TEXT)'],
  options: { inactivityTimeout: 3_000 },
  handlers: {
    /** Attempt 1 commits a row, calls, and waits outside Restate: shut down and restarted. */
    restarts: async (ctx: restate.SessionContext) => {
      const [[count]] = (await ctx.db.values('SELECT count(*) FROM t')) as [[number]];
      see(ctx.key, {
        ctx,
        db: ctx.db,
        completed: ctx.request.attemptCompletedSignal,
        completedAtStart: ctx.request.attemptCompletedSignal.aborted,
        id: ctx.request.id,
        attempt: ctx.request.attempt,
        count,
      });
      await echo(ctx, ctx.request.attempt);
      if (ctx.request.attempt === 1) {
        await ctx.db.execute("INSERT INTO t VALUES ('one')");
        await gate(`restarts/${ctx.key}`);
      }
      return count;
    },
    /** Attempt 1 is shut down inside a paused stoppable scope, and runs on after its end. */
    endsWhileRunning: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt > 1) return 'second';
      await ctx.db.values('SELECT 1');
      const order: string[] = [];
      const completed = ctx.request.attemptCompletedSignal;
      completed.addEventListener('abort', () => order.push('completed'));
      let stop: AbortSignal | undefined;
      await ctx.stoppable(async (signal) => {
        stop = signal;
        signal.addEventListener('abort', () => order.push('stop'));
        await ctx.suspendable(() => aborted(completed));
      });
      const reason = completed.reason as Error;
      let rpcReason: unknown;
      await echo(ctx, 'late').catch((error: unknown) => (rpcReason = error));
      const sent = await said(() => ctx.send({ service: 'SemEcho', key: ctx.key, handler: 'echo', input: 'late' }));
      const late = await ctx.stoppable(async (signal) => ({ aborted: signal.aborted, same: signal.reason === reason }));
      const first = await said(() => ctx.db.values('SELECT 1'));
      const second = await said(() => ctx.db.values('SELECT 1'));
      see(ctx.key, {
        order,
        reason: reason.name,
        stopSame: stop?.reason === reason,
        rpcSame: rpcReason === reason,
        send: sent,
        late,
        first,
        second,
      });
      return 'first';
    },
    /** Work in `ctx.working` longer than the timeout. */
    works: async (ctx: restate.SessionContext) => {
      await ctx.working(() => sleep(LONG_MS));
      return ctx.request.attempt;
    },
    /** The same work on attempt 1, outside any scope. */
    silent: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt === 1) await sleep(LONG_MS);
      return ctx.request.attempt;
    },
    /** Work in an `openScope` scope, inside `ctx.suspendable`: pinned or not, found by the locator or not. */
    scoped: async (ctx: restate.SessionContext, input: { pinned: boolean; locate: boolean }) => {
      if (ctx.request.attempt > 1) return ctx.request.attempt;
      const scope = openScope(ctx, { pinned: input.pinned });
      if (input.locate) located.set(ctx.key, scope);
      try {
        await ctx.suspendable(() => sleep(LONG_MS));
      } finally {
        located.delete(ctx.key);
        scope.release();
      }
      return ctx.request.attempt;
    },
    /** A `ctx.working` opened inside a `ctx.suspendable` inside a `ctx.working`. */
    inner: async (ctx: restate.SessionContext) => {
      await ctx.working(() => ctx.suspendable(() => ctx.working(() => sleep(LONG_MS))));
      return ctx.request.attempt;
    },
    /** A call the test answers, made inside `ctx.working`, in a `ctx.suspendable` or not. */
    keptCall: async (ctx: restate.SessionContext, suspendable: boolean) => {
      const answer = await ctx.working(() =>
        suspendable ? ctx.suspendable(() => slow(ctx, `${ctx.request.id}/wait`)) : slow(ctx, `${ctx.request.id}/wait`),
      );
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** A stoppable scope that waits for its signal, stores a row, and throws if `fail`. */
    stops: async (ctx: restate.SessionContext, fail: boolean) => {
      await ctx.stoppable(async (signal) => {
        ready.add(ctx.key);
        await aborted(signal);
        see(ctx.key, { reason: (signal.reason as Error).name });
        await ctx.db.execute("INSERT INTO t VALUES ('stopped')");
        if (fail) throw new Error('stopped');
      });
      return 'answered';
    },
    /** `explicitCancellation`: the signal aborts; the writes and a call after it land, and the handler answers. */
    explicit: {
      explicitCancellation: true,
      handler: async (ctx: restate.SessionContext) => {
        await ctx.stoppable(async (signal) => {
          ready.add(ctx.key);
          await aborted(signal);
        });
        const write = await said(() => ctx.db.execute("INSERT INTO t VALUES ('after')"));
        const called = await said(() => echo(ctx, 'after'));
        return `${write},${called}`;
      },
    },
    /**
     * `ctx.working` that the test holds through a cancellation; then what
     * `next` says: the next database calls, a send first, or a call made
     * before and not awaited; and a TerminalError of its own if `fail`.
     */
    ignores: async (ctx: restate.SessionContext, input: { next: 'db' | 'send' | 'unawaited'; fail?: boolean }) => {
      let unawaited: Promise<unknown> | undefined;
      if (input.next === 'unawaited') unawaited = slow(ctx).catch((error: unknown) => (error as Error).name);
      await ctx.working(async () => {
        ready.add(ctx.key);
        await gate(`ignores/${ctx.key}`);
      });
      const steps: string[] = [];
      if (input.next === 'send') {
        steps.push(await said(() => ctx.send({ service: 'SemEcho', key: ctx.key, handler: 'echo', input: 'x' })));
        steps.push(await said(() => ctx.cancel(NO_INVOCATION)));
      }
      steps.push(await said(() => ctx.db.values('SELECT 1')));
      steps.push(await said(() => ctx.db.values('SELECT 1')));
      if (unawaited !== undefined) steps.push(String(await unawaited));
      if (input.fail) throw new restate.TerminalError('a failure of its own', { errorCode: 418 });
      return steps.join(',');
    },
    /**
     * A call the cancellation fails (it is delivered); then, on the same
     * attempt, a second call it waits for silently. A later attempt answers.
     */
    afterCancel: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt > 1) return `attempt ${ctx.request.attempt}`;
      const first = await said(() => slow(ctx));
      const second = await ctx.rpc<string>({ service: 'SemSlow', key: `${ctx.key}-b`, handler: 'wait', input: null });
      return `${first},${second}`;
    },
    /** A call it does not await, then a wait outside Restate: silent with the call's result outstanding. */
    unawaitedWait: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt === 1) {
        void slow(ctx).catch(() => {});
        await gate(`unawaited/${ctx.key}`);
      }
      return `attempt ${ctx.request.attempt}`;
    },
    /** A send Restate would refuse (an empty idempotency key). */
    refusedSend: async (ctx: restate.SessionContext) => {
      try {
        ctx.send({ service: 'SemEcho', key: ctx.key, handler: 'echo', input: 'x', idempotencyKey: '' });
        return 'sent';
      } catch (error) {
        return `${(error as restate.TerminalError).code} ${(error as Error).message}`;
      }
    },
    /** Attempt 1 fails with a retry delay; attempt 2 answers. */
    retries: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt === 1) throw Object.assign(new Error('again'), { retryAfter: { milliseconds: 500 } });
      return ctx.request.attempt;
    },
    /** Throws `Mapped`, which its `asTerminalError` maps to a TerminalError of code 422. */
    mapped: {
      asTerminalError: (error: unknown) =>
        error instanceof Mapped ? new restate.TerminalError('mapped', { errorCode: 422 }) : undefined,
      handler: async () => {
        throw new Mapped('raw');
      },
    },
    /** Records why the request's signal aborted: after its value (`value`), or after a retryable error on attempt 1. */
    endReason: async (ctx: restate.SessionContext, how: 'value' | 'retryable') => {
      const signal = ctx.request.attemptCompletedSignal;
      signal.addEventListener('abort', () =>
        see(ctx.key, { attempt: ctx.request.attempt, reason: (signal.reason as Error).name }),
      );
      if (how === 'retryable' && ctx.request.attempt === 1)
        throw Object.assign(new Error('again'), { retryAfter: 100 });
      return ctx.request.attempt;
    },
    /** A TerminalError whose code the protocol cannot carry. */
    bigCode: async () => {
      throw new restate.TerminalError('too big', { errorCode: 70_000 });
    },
    /** Takes a number. */
    number: async (_ctx: restate.SessionContext, n: number) => n,
  },
  views: {
    rows: async (ctx: restate.ViewContext) => (await ctx.db.values('SELECT v FROM t')).map((r) => r[0]),
    writes: async (ctx: restate.ViewContext) => ctx.db.query("INSERT INTO t VALUES ('view') RETURNING v"),
  },
});

const semEcho = restate.object({
  name: 'SemEcho',
  handlers: { echo: async (_ctx: restate.ObjectContext, what: unknown) => what },
});
/** Waits on an awakeable registered in `held`, which the test resolves. */
const semSlow = restate.object({
  name: 'SemSlow',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`SemSlow/${ctx.key}`, id);
      return promise;
    },
  },
});

const rows = async (key: string) => (await call(`Sem/${key}/rows`)).body;
/** The calls `id` made to `target` (`Service/key/handler`). */
const made = async (id: string, target: string) => (await callees(id)).filter((c) => c.target === target);

describe.skipIf(skip)('the semantics of a session handler, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([sem, semEcho, semSlow]));
  });
  afterAll(async () => {
    for (const key of ['r1']) open(`restarts/${key}`);
    await close?.();
  });

  describe('attempts', () => {
    it('[S-1][S-2][S-3] a retry runs from the first line with a new context and database, finds what was committed, and makes the call again', async () => {
      const id = await send('Sem/r1/restarts');
      expect(await attach(id)).toMatchObject({ status: 200, body: 1 });
      expect(await outcomes(id)).toEqual(['restarted', 'returned']);
      const [first, second] = seen.get('r1')!;
      expect(second!.ctx).not.toBe(first!.ctx);
      expect(second!.db).not.toBe(first!.db);
      expect(second!.completed).not.toBe(first!.completed);
      expect((first!.completed as AbortSignal).aborted).toBe(true);
      expect(second!.completedAtStart).toBe(false);
      // The same invocation id on both attempts, the invocation's own; the attempt's number.
      expect([first!.id, second!.id]).toEqual([id, id]);
      expect([first!.attempt, second!.attempt]).toEqual([1, 2]);
      expect([first!.count, second!.count]).toEqual([0, 1]);
      // A call without a key is made again by the retry: two invocations of the callee.
      expect(await made(id, 'SemEcho/r1/echo')).toHaveLength(2);
    });

    it('[S-5] a view reads empty tables on a key never written, and a write through it fails with a TerminalError', async () => {
      expect(await rows('v-new')).toEqual([]);
      const written = await call('Sem/v-new/writes');
      expect(written.status).toBe(500);
      expect(written.text).toMatch(/query_only|readonly|read-only/i);
      expect(await rows('v-new')).toEqual([]);
    });
  });

  describe('keep-alive', () => {
    it('[S-8][S-9][S-10] work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted', async () => {
      expect((await call('Sem/k1/works')).body).toBe(1);
      expect(await outcomes(await idOf('k1', 'works'))).toEqual(['returned']);
      expect((await call('Sem/k2/silent')).body).toBe(2);
      expect(await outcomes(await idOf('k2', 'silent'))).toEqual(['restarted', 'returned']);
    });

    it('[S-25][S-26] ctx.suspendable pauses an openScope scope only when a locator finds it, and never a pinned one', async () => {
      // Found and unpinned: paused, so the attempt is shut down, and restarted (it waits for nothing).
      expect((await call('Sem/p1/scoped', { pinned: false, locate: true })).body).toBe(2);
      expect(await outcomes(await idOf('p1', 'scoped'))).toEqual(['restarted', 'returned']);
      // Found and pinned: kept alive.
      expect((await call('Sem/p2/scoped', { pinned: true, locate: true })).body).toBe(1);
      expect(await outcomes(await idOf('p2', 'scoped'))).toEqual(['returned']);
      // Not found (an openScope scope is in no async context): kept alive.
      expect((await call('Sem/p3/scoped', { pinned: false, locate: false })).body).toBe(1);
      expect(await outcomes(await idOf('p3', 'scoped'))).toEqual(['returned']);
    });

    it('[S-26] a scope opened inside ctx.suspendable keeps the attempt alive', async () => {
      expect((await call('Sem/i1/inner')).body).toBe(1);
      expect(await outcomes(await idOf('i1', 'inner'))).toEqual(['returned']);
    });

    it('[S-27] a call awaited inside ctx.working is kept alive past the timeout, and answers to the same attempt', async () => {
      const id = await send('Sem/c1/keptCall', false);
      await until('the held call', () => held.has('SemSlow/c1'));
      await sleep(LONG_MS);
      await resolveAwakeable(held.get('SemSlow/c1')!, 'paid');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 1' });
      expect(await outcomes(id)).toEqual(['returned']);
    });

    it('[S-11][S-25][S-26][S-27][S-28] the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key', async () => {
      const id = await send('Sem/c2/keptCall', true);
      await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
      await resolveAwakeable(held.get('SemSlow/c2')!, 'paid');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
      expect(await outcomes(id)).toEqual(['suspended', 'returned']);
      expect(await made(id, 'SemSlow/c2/wait')).toHaveLength(1);
    });
  });

  describe('the end of an attempt', () => {
    it('[S-12][S-13][S-14][S-15] at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed', async () => {
      expect((await call('Sem/e1/endsWhileRunning')).body).toBe('second');
      await until('the first attempt to run on', () => seen.has('e1'));
      const [first] = seen.get('e1')!;
      expect(first).toEqual({
        order: ['stop', 'completed'],
        reason: 'AttemptShutDown',
        stopSame: true,
        rpcSame: true,
        send: 'ok',
        late: { aborted: true, same: true },
        first: 'Error: the database is closed',
        second: 'AttemptShutDown',
      });
    });

    it('[S-30] a send Restate would refuse throws a TerminalError of code 400 at once', async () => {
      expect((await call('Sem/s1/refusedSend')).body).toBe('400 the idempotency key is empty');
    });

    it('[S-33] a retryable error with a retry delay fails the attempt, and Restate retries it', async () => {
      expect((await call('Sem/x1/retries')).body).toBe(2);
      const ended = await outcomes(await idOf('x1', 'retries'));
      expect(ended).toHaveLength(2);
      expect(ended.at(-1)).toBe('returned');
    });

    it('[S-33] asTerminalError maps an error it names to the TerminalError it returns', async () => {
      const ended = await call('Sem/x4/mapped');
      expect(ended.status).toBe(422);
      expect(ended.text).toContain('mapped');
    });

    it('[S-12] after the value is written the request’s signal aborts with AttemptShutDown, after a retryable error with AttemptFailed', async () => {
      expect((await call('Sem/x5/endReason', 'value')).body).toBe(1);
      await until('the signal of x5', () => seen.has('x5'));
      expect(seen.get('x5')).toEqual([{ attempt: 1, reason: 'AttemptShutDown' }]);
      expect((await call('Sem/x6/endReason', 'retryable')).body).toBe(2);
      await until('both signals of x6', () => (seen.get('x6')?.length ?? 0) === 2);
      expect(seen.get('x6')).toEqual([
        { attempt: 1, reason: 'AttemptFailed' },
        { attempt: 2, reason: 'AttemptShutDown' },
      ]);
    });

    it('[S-33] a TerminalError whose code the protocol cannot carry ends the invocation with 500', async () => {
      const ended = await call('Sem/x2/bigCode');
      expect(ended.status).toBe(500);
      expect(ended.text).toContain('too big');
    });

    it('[S-38] input that cannot be deserialized ends the invocation with a TerminalError of code 400', async () => {
      const ended = await callRaw('Sem/x3/number', 'not json');
      expect(ended.status).toBe(400);
      expect(ended.text).toMatch(/deserialize/);
    });
  });

  describe('cancellation', () => {
    it('[S-24][A-6] an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives', async () => {
      const id = await send('Sem/a1/afterCancel');
      await until('the held call', () => held.has('SemSlow/a1'));
      await admin(id, 'cancel');
      // The first call took the cancellation; the second is made after it, and waited for silently.
      await until('the second call', () => held.has('SemSlow/a1-b'));
      await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
      await sleep(LONG_MS);
      expect(await outcomes(id)).toEqual(['suspended']);
      await resolveAwakeable(held.get('SemSlow/a1-b')!, 'second');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'attempt 2' });
      expect((await causes(id))[1]).toMatchObject({ kind: 'wake_up', woken_by: { kind: 'result' } });
    });

    it('[S-11][S-25] silent with a call it does not await still outstanding, the attempt is shut down and suspends; the result wakes the invocation', async () => {
      const id = await send('Sem/u1/unawaitedWait');
      await until('the held call', () => held.has('SemSlow/u1'));
      await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
      await resolveAwakeable(held.get('SemSlow/u1')!, 'late');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'attempt 2' });
      expect(await outcomes(id)).toEqual(['suspended', 'returned']);
      expect((await causes(id))[1]).toMatchObject({ kind: 'wake_up', woken_by: { kind: 'result' } });
      open('unawaited/u1');
    });

    it('[S-15][S-18][S-22] the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled', async () => {
      const id = await send('Sem/n1/stops', true);
      await until('the stoppable scope', () => ready.has('n1'));
      await admin(id, 'cancel');
      expect((await attach(id)).status).toBe(409);
      expect(seen.get('n1')).toEqual([{ reason: 'CancelledError' }]);
      expect(await rows('n1')).toEqual(['stopped']);
    });

    it('[S-18][S-22] a handler that answers once its stoppable work stopped answers: the cancellation was delivered', async () => {
      const id = await send('Sem/n2/stops', false);
      await until('the stoppable scope', () => ready.has('n2'));
      await admin(id, 'cancel');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'answered' });
    });

    it('[S-17] with explicitCancellation the signal aborts and nothing else: the write and the call after it land, and the handler answers', async () => {
      const id = await send('Sem/n3/explicit');
      await until('the stoppable scope', () => ready.has('n3'));
      await admin(id, 'cancel');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'ok,ok' });
      expect(await rows('n3')).toEqual(['after']);
    });

    it('[S-19][S-22] work in ctx.working runs to its end; the next database call fails with the CancelledError, the one after works, and the handler answers', async () => {
      const id = await send('Sem/n4/ignores', { next: 'db' });
      await cancelWhileHeld(id, 'n4');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'CancelledError,ok' });
    });

    it('[S-19][S-22] a handler that fails after the cancellation reached it ends as cancelled, whatever it threw', async () => {
      const id = await send('Sem/n5/ignores', { next: 'db', fail: true });
      await cancelWhileHeld(id, 'n5');
      expect((await attach(id)).status).toBe(409);
    });

    it('[S-20][S-36] a send and a cancel do not take an owed cancellation: the database call after them does', async () => {
      const id = await send('Sem/n6/ignores', { next: 'send' });
      await cancelWhileHeld(id, 'n6');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'ok,ok,CancelledError,ok' });
      expect(await made(id, 'SemEcho/n6/echo')).toHaveLength(1);
    });

    it('[S-18][S-23] a call the handler does not await takes the cancellation, and is cancelled: the next database call is not failed', async () => {
      const id = await send('Sem/n7/ignores', { next: 'unawaited' });
      await until('the held call', () => held.has('SemSlow/n7'));
      await cancelWhileHeld(id, 'n7');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'ok,ok,CancelledError' });
      await until('the callee cancelled', async () => (await made(id, 'SemSlow/n7/wait'))[0]?.status === 'completed');
      expect((await made(id, 'SemSlow/n7/wait'))[0]!.completion_failure).toMatch(/409|[Cc]ancel/);
    });
  });
});

/** The latest invocation of `Sem/<key>/<handler>`. */
const idOf = (key: string, handler: string): Promise<string> => invocationOf('Sem', key, handler);

/**
 * Cancel invocation `id` while its handler is held in `ctx.working`, then let
 * it go on. The driver takes the cancel signal at its next tick, which no
 * event of the handler's shows: the test waits a second for it.
 */
async function cancelWhileHeld(id: string, key: string): Promise<void> {
  await until('the held work', () => ready.has(key) && isWaiting(`ignores/${key}`));
  await admin(id, 'cancel');
  await sleep(1_000);
  open(`ignores/${key}`);
}

/** A call through the ingress with `body` as it is. */
async function callRaw(path: string, body: string): Promise<{ status: number; text: string }> {
  const r = await fetch(`${(server as { ingress: string }).ingress}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  return { status: r.status, text: await r.text() };
}
