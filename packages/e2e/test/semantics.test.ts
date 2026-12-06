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
import { database, locateScopes, openScope, type Scope } from '@restatedev/sessions/internal';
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
  query,
  resolveAwakeable,
  send,
  serve,
  server,
  skip,
  until,
} from './restate.ts';

/** Longer than the server's inactivity timeout. */
const LONG_MS = 4_500;
/** The retry delay the `retries` handler asks for, in seconds. */
const RETRY_S = 3;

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

/** The calls a handler started and left, neither awaited nor caught, by key: a test looks at them afterwards. */
const left = new Map<string, Promise<unknown>>();

/** Keys whose handler reached the point where the test acts. */
const ready = new Set<string>();
/** Keys whose first attempt's function has settled. */
const settled = new Set<string>();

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
/** An error the `mapped` handler's `asTerminalError` maps to a plain Error. */
class Plain extends Error {}

/** The first column of the rows `sql` reads in `db`. */
const firsts = async (db: restate.Database, sql: string) => (await db.values(sql)).map((r) => r[0]);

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
    /**
     * Attempt 1 opens the object's database and a second one (`other`), then waits with nothing keeping it alive
     * until Restate shuts it down. At the end, `when` (inside the abort listener of `attemptCompletedSignal`, a
     * microtask after it, a macrotask after it, 200 ms after it, or inside the abort listener of the stop signal,
     * which aborts first), it makes four calls, each before the one before settles: a read, a write and a transaction
     * on the object's database, and a write on `other`. With `transaction`, it waits in a transaction body that wrote
     * a row, and at the end makes a statement in that body and returns: what the statement and the transaction got.
     * Attempt 2 returns the rows of both databases.
     */
    callsAfterItsEnd: async (
      ctx: restate.SessionContext,
      when: 'listener' | 'microtask' | 'macrotask' | 'later' | 'stop' | 'transaction',
    ) => {
      const other = database(ctx.db, 'other');
      if (ctx.request.attempt > 1) {
        return { t: await firsts(ctx.db, 'SELECT v FROM t'), o: await firsts(other, 'SELECT v FROM o') };
      }
      await ctx.db.values('SELECT 1');
      await other.execute('CREATE TABLE IF NOT EXISTS o (v TEXT)');
      const completed = ctx.request.attemptCompletedSignal;
      if (when === 'transaction') {
        let statement: Promise<string> | undefined;
        const transaction = said(() =>
          ctx.db.transaction(async (tx) => {
            await tx.execute("INSERT INTO t VALUES ('before the end')");
            await ctx.stoppable(() => ctx.suspendable(() => aborted(completed)));
            statement = said(() => tx.execute("INSERT INTO t VALUES ('after the end')"));
            await statement;
          }),
        );
        await aborted(completed);
        await sleep(400);
        see(ctx.key, { steps: [await statement, await transaction] });
        return 'first';
      }
      let steps: Promise<string>[] = [];
      const calls = () => {
        steps = [
          said(() => ctx.db.values('SELECT 1')),
          said(() => ctx.db.execute(`INSERT INTO t VALUES ('${when}')`)),
          said(() => ctx.db.transaction((tx) => tx.execute(`INSERT INTO t VALUES ('${when} in a transaction')`))),
          said(() => other.execute(`INSERT INTO o VALUES ('${when}')`)),
        ];
      };
      completed.addEventListener(
        'abort',
        () => {
          if (when === 'listener') calls();
          else if (when === 'microtask') queueMicrotask(calls);
          else if (when !== 'stop') setTimeout(calls, when === 'macrotask' ? 0 : 200);
        },
        { once: true },
      );
      await ctx.stoppable((signal) => {
        if (when === 'stop') signal.addEventListener('abort', calls, { once: true });
        return ctx.suspendable(() => aborted(completed));
      });
      await sleep(400);
      see(ctx.key, { steps: await Promise.all(steps) });
      return 'first';
    },
    /**
     * Attempt 1 is shut down with a call pending in a paused stoppable scope,
     * records the order it saw the end in, sends and cancels after it, and
     * runs on until the test lets it go. Attempt 2 reaches the call by its key.
     */
    endsWithCall: async (ctx: restate.SessionContext, victim: string) => {
      const key = `${ctx.request.id}/held`;
      if (ctx.request.attempt > 1) {
        const answer = await slow(ctx, key);
        see(ctx.key, { second: answer, firstSettled: settled.has(ctx.key) });
        return `${answer} on attempt ${ctx.request.attempt}`;
      }
      const order: string[] = [];
      const completed = ctx.request.attemptCompletedSignal;
      completed.addEventListener('abort', () => order.push('completed'));
      const pending = slow(ctx, key).catch((error: unknown) => (order.push('rpc'), error));
      const rejected = await ctx.stoppable(async (signal) => {
        signal.addEventListener('abort', () => order.push('stop'));
        return ctx.suspendable(() => pending);
      });
      const sent = await said(() =>
        ctx.send({ service: 'SemEcho', key: `${ctx.key}-late`, handler: 'echo', input: 'late' }),
      );
      const cancelled = await said(() => ctx.cancel(victim));
      see(ctx.key, { order, same: rejected === completed.reason, sent, cancelled });
      await gate(`endsWithCall/${ctx.key}`);
      settled.add(ctx.key);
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
    /** On attempt 1, `ctx.suspendable` beside a `ctx.working` (`beside`), or outside any scope. */
    besideOrOutside: async (ctx: restate.SessionContext, beside: boolean) => {
      if (ctx.request.attempt > 1) return ctx.request.attempt;
      if (beside) await Promise.all([ctx.working(() => sleep(LONG_MS)), ctx.suspendable(() => sleep(LONG_MS))]);
      else await ctx.suspendable(() => sleep(LONG_MS));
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
    /** `explicitCancellation` with a call in flight through the cancellation: it answers the handler. */
    explicitCall: {
      explicitCancellation: true,
      handler: async (ctx: restate.SessionContext) => {
        const pending = slow(ctx, `${ctx.request.id}/held`);
        await ctx.stoppable(async (signal) => {
          ready.add(ctx.key);
          await aborted(signal);
        });
        see(ctx.key, { stopped: true });
        return `${await pending} on attempt ${ctx.request.attempt}`;
      },
    },
    /**
     * `ctx.working` that the test holds through a cancellation; then what
     * `next` says: the next database calls, a send first, or a call made
     * before and not awaited; and a TerminalError of its own if `fail`.
     */
    ignores: async (
      ctx: restate.SessionContext,
      input: { next: 'db' | 'send' | 'unawaited' | 'rpc'; fail?: boolean },
    ) => {
      let unawaited: Promise<unknown> | undefined;
      if (input.next === 'unawaited') unawaited = slow(ctx).catch((error: unknown) => (error as Error).name);
      await ctx.working(async () => {
        ready.add(ctx.key);
        await gate(`ignores/${ctx.key}`);
      });
      const steps: string[] = [];
      if (input.next === 'rpc') steps.push(await said(() => echo(ctx, 'owed')));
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
    /**
     * Starts a call it neither awaits nor catches, and returns: the call rejects at the attempt's end, unhandled by
     * it. It keeps the call in `left`, and what `attemptCompletedSignal` aborted with in `seen`.
     */
    startsAndReturns: async (ctx: restate.SessionContext) => {
      left.set(ctx.key, slow(ctx));
      const completed = ctx.request.attemptCompletedSignal;
      completed.addEventListener('abort', () => see(ctx.key, { end: completed.reason as Error }), { once: true });
      return 'returned';
    },
    /** A send with a delay given as a Duration. */
    delayedSend: async (ctx: restate.SessionContext) => {
      ctx.send({ service: 'SemEcho', key: ctx.key, handler: 'echo', input: 'later', delay: { seconds: 2 } });
      return 'sent';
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
      if (ctx.request.attempt === 1) throw Object.assign(new Error('again'), { retryAfter: { seconds: RETRY_S } });
      return ctx.request.attempt;
    },
    /**
     * Its `asTerminalError` maps `Mapped` to a TerminalError of code 422 and
     * `Plain` to a plain Error, and leaves the rest. Attempt 1 throws what
     * `what` names; a later attempt answers.
     */
    mapped: {
      asTerminalError: (error: unknown) =>
        error instanceof Mapped
          ? new restate.TerminalError('mapped', { errorCode: 422 })
          : error instanceof Plain
            ? // The SDK's type says a TerminalError; a plain Error is what an untyped caller may return.
              (new Error('plain') as restate.TerminalError)
            : undefined,
      handler: async (ctx: restate.SessionContext, what: 'mapped' | 'plain' | 'other') => {
        if (ctx.request.attempt > 1) return ctx.request.attempt;
        throw what === 'mapped' ? new Mapped('raw') : what === 'plain' ? new Plain('raw') : new Error('again');
      },
    },
    /**
     * Records why the request's signal and the stop signal (through a scope
     * left open) aborted: after its value (`value`), or after a retryable
     * error on attempt 1.
     */
    endReason: async (ctx: restate.SessionContext, how: 'value' | 'retryable') => {
      const signal = ctx.request.attemptCompletedSignal;
      const stop = openScope(ctx).signal;
      stop.addEventListener('abort', () =>
        see(ctx.key, { attempt: ctx.request.attempt, stop: (stop.reason as Error).name }),
      );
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
    open('endsWithCall/e2');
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

    it('[S-25][S-26] ctx.suspendable beside a ctx.working leaves the attempt alive; outside any scope it just runs, and the silent attempt is restarted', async () => {
      expect((await call('Sem/b1/besideOrOutside', true)).body).toBe(1);
      expect(await outcomes(await idOf('b1', 'besideOrOutside'))).toEqual(['returned']);
      expect((await call('Sem/b2/besideOrOutside', false)).body).toBe(2);
      expect(await outcomes(await idOf('b2', 'besideOrOutside'))).toEqual(['restarted', 'returned']);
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
      // The send after the end was dropped: the callee was never invoked.
      expect(await made(await idOf('e1', 'endsWhileRunning'), 'SemEcho/e1/echo')).toEqual([]);
    });

    it('[S-13][S-14] a database call made after the attempt ended does not run: the first on an open session rejects with "the database is closed", the next with AttemptShutDown, in an abort listener of the stop signal or of the end, or later; in a transaction body, its statement does not run and it does not commit; the next attempt finds nothing written', async () => {
      const whens = [
        ...Array.from({ length: 8 }, () => 'listener' as const),
        ...Array.from({ length: 4 }, () => 'microtask' as const),
        'macrotask' as const,
        'later' as const,
        ...Array.from({ length: 4 }, () => 'stop' as const),
      ];
      const keys = whens.map((when, i) => `x${i}-${when}`);
      const inTransaction = ['y0-transaction', 'y1-transaction'];
      const answers = await Promise.all([
        ...keys.map((key, i) => call(`Sem/${key}/callsAfterItsEnd`, whens[i])),
        ...inTransaction.map((key) => call(`Sem/${key}/callsAfterItsEnd`, 'transaction')),
      ]);
      await until('the first attempts to settle', () => [...keys, ...inTransaction].every((key) => seen.has(key)));
      const refused = [
        'Error: the database is closed',
        'AttemptShutDown',
        'AttemptShutDown',
        'Error: the database is closed',
      ];
      // In a transaction body: the statement does not run, and the transaction does not commit.
      const closed = ['Error: the database is closed', 'Error: the database is closed'];
      expect(Object.fromEntries([...keys, ...inTransaction].map((key) => [key, seen.get(key)![0]!.steps]))).toEqual(
        Object.fromEntries([...keys.map((key) => [key, refused]), ...inTransaction.map((key) => [key, closed])]),
      );
      expect(answers.map((a) => a.body)).toEqual([...keys, ...inTransaction].map(() => ({ t: [], o: [] })));
    });

    it('[S-12][S-13] with a call pending at a shutdown, the handler sees the stop signal, then the request’s signal, then the call’s rejection, one error; a send and a cancel after it reach nothing; the next attempt runs while the first function still does', async () => {
      const victim = await send('SemSlow/e2-victim/wait');
      await until('the victim waiting', () => held.has('SemSlow/e2-victim'));
      const id = await send('Sem/e2/endsWithCall', victim);
      await until('the first attempt to see its end', () => seen.has('e2'));
      expect(seen.get('e2')![0]).toEqual({
        order: ['stop', 'completed', 'rpc'],
        same: true,
        sent: 'ok',
        cancelled: 'ok',
      });
      await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
      await resolveAwakeable(held.get('SemSlow/e2')!, 'paid');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
      expect(await outcomes(id)).toEqual(['suspended', 'returned']);
      // The response of attempt 1 ended without its function: attempt 2 ran and answered meanwhile.
      expect(seen.get('e2')![1]).toEqual({ second: 'paid', firstSettled: false });
      open('endsWithCall/e2');
      await until('the first function to settle', () => settled.has('e2'));
      expect(await made(id, 'SemEcho/e2-late/echo')).toEqual([]);
      expect(await made(id, 'SemSlow/e2/wait')).toHaveLength(1);
      // The late cancel cancelled nothing: the victim still waits, and answers.
      await resolveAwakeable(held.get('SemSlow/e2-victim')!, 'alive');
      expect(await attach(victim)).toMatchObject({ status: 200, body: 'alive' });
    });

    it("[S-12] a handler that starts a call and returns answers; the call rejects at the end with the end's error, and its rejection, which the handler never handles, is not reported unhandled", async () => {
      const unhandled: unknown[] = [];
      const report = (reason: unknown) => void unhandled.push(reason);
      process.on('unhandledRejection', report);
      try {
        expect((await call('Sem/s2/startsAndReturns')).body).toBe('returned');
        await until('the held call', () => held.has('SemSlow/s2'));
        await until("the attempt's end", () => seen.has('s2'));
        // Node reports a rejection nobody handled once the microtasks after it have run: well before this.
        await sleep(200);
        const { end } = seen.get('s2')![0] as { end: Error };
        expect(end.name).toBe('AttemptShutDown');
        await expect(left.get('s2')).rejects.toBe(end);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', report);
      }
    });

    it('[S-30] a send takes its delay as a Duration: the callee is scheduled 2 s after it was sent, and runs after it', async () => {
      expect((await call('Sem/s3/delayedSend')).body).toBe('sent');
      const id = await invocationOf('Sem', 's3', 'delayedSend');
      const [callee, ...more] = await query<{ status: string; created_at: string; scheduled_start_at: string | null }>(
        `SELECT status, created_at, scheduled_start_at FROM sys_invocation WHERE invoked_by_id = '${id}' AND target = 'SemEcho/s3/echo'`,
      );
      expect(more).toEqual([]);
      expect(callee?.status).toBe('scheduled');
      const delay = Date.parse(callee!.scheduled_start_at!) - Date.parse(callee!.created_at);
      expect(delay).toBeGreaterThanOrEqual(1_900);
      expect(delay).toBeLessThan(2_600);
      await until('the delayed callee', async () => (await made(id, 'SemEcho/s3/echo'))[0]?.status === 'completed');
    });

    it('[S-30] a send Restate would refuse throws a TerminalError of code 400 at once', async () => {
      expect((await call('Sem/s1/refusedSend')).body).toBe('400 the idempotency key is empty');
    });

    it('[S-33] a retryable error with a retry delay fails the attempt, and Restate retries it after that delay', async () => {
      const id = await send('Sem/x1/retries');
      await until('the failed attempt', async () => (await outcomes(id)).length === 1);
      const [{ status }] = (await query<{ status: string }>(
        `SELECT status FROM sys_invocation WHERE id = '${id}'`,
      )) as [{ status: string }];
      expect(status).toBe('backing-off');
      expect(await attach(id)).toMatchObject({ status: 200, body: 2 });
      expect(await outcomes(id)).toEqual(['failed', 'returned']);
      // Restate scheduled the next attempt the delay after the failure, not its retry policy's interval.
      const record = await query<{ event_type: string; event_json: string; appended_at: string }>(
        `SELECT event_type, event_json, appended_at FROM sys_journal_events WHERE id = '${id}' ORDER BY lsn`,
      );
      const failedAt = Date.parse(record.find((r) => r.event_type === 'AttemptEnded')!.appended_at);
      const second = record
        .filter((r) => r.event_type === 'AttemptStarted')
        .map((r) => JSON.parse(r.event_json) as { attempt: number; scheduled_at: number })
        .find((e) => e.attempt === 2)!;
      expect(second.scheduled_at - failedAt).toBeGreaterThanOrEqual(RETRY_S * 1000 - 100);
      expect(second.scheduled_at - failedAt).toBeLessThan(RETRY_S * 1000 + 1000);
    });

    it('[S-33] asTerminalError maps an error it names to the TerminalError it returns; a plain Error it returns is retried, as the rest, as the SDK does', async () => {
      const mapped = await call('Sem/x4/mapped', 'mapped');
      expect(mapped.status).toBe(422);
      expect(mapped.text).toContain('mapped');
      expect((await call('Sem/x7/mapped', 'plain')).body).toBe(2);
      expect(await outcomes(await idOf('x7', 'mapped'))).toHaveLength(2);
      expect((await call('Sem/x8/mapped', 'other')).body).toBe(2);
    });

    it('[S-12] after the value is written the stop signal and then the request’s signal abort with AttemptShutDown, after a retryable error with AttemptFailed', async () => {
      expect((await call('Sem/x5/endReason', 'value')).body).toBe(1);
      await until('the signals of x5', () => (seen.get('x5')?.length ?? 0) === 2);
      expect(seen.get('x5')).toEqual([
        { attempt: 1, stop: 'AttemptShutDown' },
        { attempt: 1, reason: 'AttemptShutDown' },
      ]);
      expect((await call('Sem/x6/endReason', 'retryable')).body).toBe(2);
      await until('the signals of x6', () => (seen.get('x6')?.length ?? 0) === 4);
      expect(seen.get('x6')).toEqual([
        { attempt: 1, stop: 'AttemptFailed' },
        { attempt: 1, reason: 'AttemptFailed' },
        { attempt: 2, stop: 'AttemptShutDown' },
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
    it('[S-16][S-24][A-6] an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled', async () => {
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
      // One cancellation per attempt: the first call took it; the second, made after, was not cancelled at a later tick.
      const [first, second] = await callees(id);
      expect(first).toMatchObject({ target: 'SemSlow/a1/wait' });
      expect(first!.completion_failure).toMatch(/409|[Cc]ancel/);
      expect(second).toMatchObject({ target: 'SemSlow/a1-b/wait', status: 'completed' });
      expect(second!.completion_failure ?? null).toBeNull();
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

    it('[S-17] with explicitCancellation a call in flight through the cancellation is not rejected or cancelled: it answers the handler', async () => {
      const id = await send('Sem/n8/explicitCall');
      await until('the held call and the stoppable scope', () => held.has('SemSlow/n8') && ready.has('n8'));
      await admin(id, 'cancel');
      await until('the stop signal', () => seen.has('n8'));
      await resolveAwakeable(held.get('SemSlow/n8')!, 'answered');
      expect(await attach(id)).toMatchObject({ status: 200, body: expect.stringMatching(/^answered on attempt \d$/) });
      const [callee, ...more] = await made(id, 'SemSlow/n8/wait');
      expect(more).toEqual([]);
      expect(callee).toMatchObject({ status: 'completed' });
      expect(callee!.completion_failure ?? null).toBeNull();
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

    it('[S-19] an owed cancellation refuses the next ctx.rpc before it is made: no callee; the database calls after it work', async () => {
      const id = await send('Sem/n9/ignores', { next: 'rpc' });
      await cancelWhileHeld(id, 'n9');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'CancelledError,ok,ok' });
      expect(await made(id, 'SemEcho/n9/echo')).toEqual([]);
    });

    it('[S-20][S-36] a send and a cancel do not take an owed cancellation: the database call after them does', async () => {
      const id = await send('Sem/n6/ignores', { next: 'send' });
      await cancelWhileHeld(id, 'n6');
      expect(await attach(id)).toMatchObject({ status: 200, body: 'ok,ok,CancelledError,ok' });
      // The caller's answer can come before the send's invocation shows in Restate's tables: wait for it, then count.
      await until('the send’s invocation', async () => (await made(id, 'SemEcho/n6/echo')).length > 0);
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
