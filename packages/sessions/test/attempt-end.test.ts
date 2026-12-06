// The database of an attempt once the attempt has ended, without a Restate
// server: a call made from then on does not run and nothing it would write is
// stored (S-13, S-14), however the call comes after the end: in a transaction
// body that outlived it, in an abort listener of the stop signal (which the
// end aborts before `attemptCompletedSignal`, S-12), during the session's own
// open, or as the handler's session is saved. Each attempt is `sqlAttempt`'s:
// its `abort` ends it as the driver does (the stop signal, then the request's
// signal), and the next attempt over the same state reads what was stored.
// What reaches the session (`Connection`) is watched by spying on its methods.
import { randomUUID } from 'node:crypto';
import * as restate from '@restatedev/sessions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection } from '../src/database.ts';
import { sqlAttempt } from './support.ts';

/** An object of its own, with a table `t`. */
const objectOf = () =>
  restate.sessionObject({ name: `end-${randomUUID()}`, schema: ['CREATE TABLE t (v TEXT)'], handlers: {}, views: {} });

/** How a step ended: `ok`, or what it threw (`Error: <message>` for a plain error). */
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

/** The rows of `t` that the next attempt over `map` finds. */
async function stored(map: Map<string, Uint8Array>, object: ReturnType<typeof objectOf>) {
  const next = sqlAttempt({ map, object, id: `next-${randomUUID()}` });
  return next.end(async () => (await next.db.values('SELECT v FROM t')).map((r) => r[0]));
}

/** `n` microtasks from now. */
const microtasks = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** `n` turns of the event loop from now, then `m` microtasks. */
const turns = async (n: number, m: number) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
  await microtasks(m);
};

/**
 * Spies on the session's methods that run SQL or save it, noting each call made once `over()` says the attempt
 * ended. A close is not noted: the end closes the session.
 */
function watch(over: () => boolean) {
  const after: string[] = [];
  const methods = Connection.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ['queryColumnsNow', 'transaction', 'save']) {
    const original = methods[method]!;
    vi.spyOn(methods, method).mockImplementation(function (this: Connection, ...args: unknown[]) {
      if (over()) after.push(`${method}(${typeof args[0] === 'string' ? args[0] : ''})`);
      return original.apply(this, args);
    });
  }
  return after;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the database once the attempt has ended', () => {
  it('[S-13][S-14] a statement a transaction body makes once the attempt ended does not run, and the transaction does not commit: the next attempt finds nothing', async () => {
    const object = objectOf();
    const map = new Map<string, Uint8Array>();
    const first = sqlAttempt({ map, object });
    first.openNow();
    const inBody = Promise.withResolvers<void>();
    let statement: string | undefined;
    // The transaction's own outcome: the attempt's ends at the end, whether or not the function settled (S-12).
    let transaction: Promise<string> | undefined;
    const ended = first.end(async () => {
      transaction = said(() =>
        first.ctx.db.transaction(async (tx) => {
          await tx.execute("INSERT INTO t VALUES ('before the end')");
          inBody.resolve();
          await aborted(first.ctx.request.attemptCompletedSignal);
          statement = await said(() => tx.execute("INSERT INTO t VALUES ('after the end')"));
          return 'returned';
        }),
      );
      return transaction;
    });
    await inBody.promise;
    first.abort();
    await ended.catch(() => undefined);
    const outcome = await transaction!;
    expect({ statement, outcome }).toEqual({
      statement: 'Error: the database is closed',
      outcome: 'Error: the database is closed',
    });
    expect(await stored(map, object)).toEqual([]);
  });

  it('[S-13][S-14] a transaction body that returns once the attempt ended, its statements made before: the transaction does not commit', async () => {
    const object = objectOf();
    const map = new Map<string, Uint8Array>();
    const first = sqlAttempt({ map, object });
    first.openNow();
    const inBody = Promise.withResolvers<void>();
    let transaction: Promise<string> | undefined;
    const ended = first.end(async () => {
      transaction = said(() =>
        first.ctx.db.transaction(async (tx) => {
          await tx.execute("INSERT INTO t VALUES ('before the end')");
          inBody.resolve();
          await aborted(first.ctx.request.attemptCompletedSignal);
          return 'returned';
        }),
      );
      return transaction;
    });
    await inBody.promise;
    first.abort();
    await ended.catch(() => undefined);
    expect(await transaction!).toBe('Error: the database is closed');
    expect(await stored(map, object)).toEqual([]);
  });

  it('[S-14] a call made in an abort listener of the stop signal at the end does not run: the stop signal aborts before the request’s signal', async () => {
    const object = objectOf();
    const map = new Map<string, Uint8Array>();
    const first = sqlAttempt({ map, object });
    first.openNow();
    const steps: Promise<string>[] = [];
    const listening = Promise.withResolvers<void>();
    const outcome = first.end(async () => {
      await first.db.values('SELECT 1');
      await first.ctx.stoppable(async (signal) => {
        signal.addEventListener(
          'abort',
          () => {
            steps.push(said(() => first.db.values('SELECT 1')));
            steps.push(said(() => first.db.execute("INSERT INTO t VALUES ('in the listener')")));
          },
          { once: true },
        );
        listening.resolve();
        await aborted(signal);
      });
      return 'returned';
    });
    await listening.promise;
    first.abort();
    await outcome.catch(() => undefined);
    expect(await Promise.all(steps)).toEqual(['Error: the database is closed', 'AttemptShutDown']);
    expect(await stored(map, object)).toEqual([]);
  });

  // The end comes some turns of the event loop and microtasks after the first call starts the session's open, for
  // each of 400 such moments: some fall between the open's own steps (the open, `PRAGMA query_only` in a view, the
  // schema), which must not go on.
  it.each([false, true])(
    '[S-14] the session’s open, the attempt ending while it is in progress, makes no call once the attempt ended (a view: %s)',
    async (view) => {
      const object = objectOf();
      const map = new Map<string, Uint8Array>();
      let over = false;
      const after = watch(() => over);
      for (let k = 0; k < 400; k++) {
        const n = `${Math.floor(k / 20)}+${k % 20}`;
        over = false;
        const first = sqlAttempt({ map, object, shared: view, id: `open-${n}` });
        first.ctx.request.attemptCompletedSignal.addEventListener('abort', () => (over = true));
        first.stop.signal.addEventListener('abort', () => (over = true));
        let call: Promise<string> | undefined;
        const outcome = first.end(() => (call = said(() => first.db.values('SELECT 1'))));
        await turns(Math.floor(k / 20), k % 20);
        first.abort();
        await outcome.catch(() => undefined);
        await call;
      }
      expect(after).toEqual([]);
    },
  );

  // The end comes `n` microtasks after the handler returned, for each `n`: one of them falls while the handler's
  // session ends, before it is saved.
  it('[S-13][S-14] the handler’s session is not saved once the attempt ended, wherever the end falls as the handler returns', async () => {
    const object = objectOf();
    const map = new Map<string, Uint8Array>();
    let over = false;
    const after = watch(() => over);
    for (let n = 0; n < 60; n++) {
      over = false;
      const first = sqlAttempt({ map, object, id: `save-${n}` });
      first.stop.signal.addEventListener('abort', () => (over = true));
      await first
        .end(async () => {
          await first.db.execute(`INSERT INTO t VALUES ('${n}')`);
          void microtasks(n).then(() => first.abort());
          return 'returned';
        })
        .catch(() => undefined);
    }
    expect(after).toEqual([]);
  });
});
