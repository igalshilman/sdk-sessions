// pi's commits (src/pi/storage.ts), each a transaction of the session: the
// adapter over a session of its own, and a turn of `withPi` whose model
// request fails, so that pi stores its retry and waits before it asks again,
// without a Restate server. A commit is one write of the attempt (`onSync`).
import * as restate from '@restatedev/sessions';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import type { SqliteExecutor } from '@earendil-works/pi-durable/storage/sqlite';
import { describe, expect, it, vi } from 'vitest';
import { sqlAttempt } from '@restatedev/sessions/test/support';
import { openSqlKvStorage, SqlKvDatabase, withPi } from '@restatedev/agents/pi';
import { say, unavailable } from './fakes/pi.ts';
import { objectOf } from './attempt.ts';

const never = (ms: number) => new Promise<'stuck'>((resolve) => setTimeout(() => resolve('stuck'), ms));

/** How `p` settled within 3 s: 'ran', its error, or 'stuck'. */
const outcome = (p: Promise<unknown>) =>
  Promise.race([
    p.then(
      () => 'ran',
      (e: unknown) => e,
    ),
    never(3000),
  ]);

/** The adapter over a fresh session: `counted.commits` counts the session's writes. */
function adapter() {
  const counted = { commits: 0 };
  const sql = sqlAttempt({ map: new Map(), onSync: async () => void counted.commits++ });
  const database = new SqlKvDatabase(sql.db);
  const run = <T>(body: (d: SqlKvDatabase) => Promise<T>) => sql.end(() => body(database));
  return { sql, database, counted, run };
}

describe("the adapter's commits", () => {
  it('writes each pi commit as a commit of the session', async () => {
    const { database, counted, run } = adapter();
    await run(async () => {
      await database.exec('CREATE TABLE t (n INTEGER)');
      await database.run('INSERT INTO t VALUES (?)', 0);
      counted.commits = 0;
      for (const n of [1, 2, 3]) {
        const before = counted.commits;
        await database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (?)', n));
        // Written once it resolves.
        expect(counted.commits).toBe(before + 1);
      }
      expect(await database.all('SELECT n FROM t ORDER BY n')).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }, { n: 3 }]);
    });
  });

  it.each([
    [
      'its first statement',
      async (tx: SqliteExecutor) => {
        await tx.run('INSERT INTO missing VALUES (1)');
        await tx.run('INSERT INTO t VALUES (100)');
      },
      /no such table/,
    ],
    [
      'its last statement',
      async (tx: SqliteExecutor) => {
        await tx.run('INSERT INTO t VALUES (100)');
        await tx.run('INSERT INTO t VALUES (101)');
        await tx.run('INSERT INTO t VALUES (101)');
      },
      /UNIQUE/,
    ],
    [
      'a statement between two',
      async (tx: SqliteExecutor) => {
        await tx.run('INSERT INTO t VALUES (100)');
        await tx.run('INSERT INTO missing VALUES (1)');
        await tx.run('INSERT INTO t VALUES (101)');
      },
      /no such table/,
    ],
    [
      'pi itself, after its statements',
      async (tx: SqliteExecutor) => {
        await tx.run('INSERT INTO t VALUES (100)');
        await tx.run('INSERT INTO t VALUES (101)');
        throw new Error('the commit failed');
      },
      /the commit failed/,
    ],
    [
      'pi itself, before any statement',
      async () => {
        throw new Error('the commit failed');
      },
      /the commit failed/,
    ],
  ])('undoes exactly the commit that fails in %s, and the commits around it stay', async (_, failing, error) => {
    const { database, counted, run } = adapter();
    await run(async () => {
      await database.exec('CREATE TABLE t (n INTEGER PRIMARY KEY)');
      counted.commits = 0;
      await database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (1)'));
      await database.transaction(async (tx) => {
        await tx.run('INSERT INTO t VALUES (2)');
        await tx.run('INSERT INTO t VALUES (3)');
      });
      await expect(database.transaction(failing)).rejects.toThrow(error);
      await database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (9)'));
      // The failed one's rows are gone, the others' stay; the failed one is not written.
      expect(await database.all('SELECT n FROM t ORDER BY n')).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 9 }]);
      expect(counted.commits).toBe(3);
      // The session goes on.
      await database.run('INSERT INTO t VALUES (10)');
      await database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (11)'));
      expect(await database.all('SELECT n FROM t WHERE n > 9 ORDER BY n')).toEqual([{ n: 10 }, { n: 11 }]);
    });
  });

  it('refuses a call to ctx.db from a pi commit at once, as a transaction of the session does, and does not hang', async () => {
    const { sql, database, run } = adapter();
    await run(async () => {
      await database.exec('CREATE TABLE t (n INTEGER)');
      for (let i = 0; i < 2; i++) {
        const refused = database.transaction(async () => {
          await sql.db.values('SELECT n FROM t');
        });
        expect(await outcome(refused)).toMatchObject({
          message: expect.stringMatching(/use the transaction handle/) as unknown,
        });
      }
      // From the adapter itself, whose statements outside a transaction are the session's.
      const again = database.transaction(async () => {
        await database.get('SELECT 1');
      });
      expect(await outcome(again)).toBeInstanceOf(Error);
      // And the adapter and the session still work.
      await database.run('INSERT INTO t VALUES (1)');
      expect(await sql.db.values('SELECT n FROM t')).toEqual([[1]]);
    });
  });

  it('rejects a pi commit whose transaction the session refuses, and the next one commits: nothing latches', async () => {
    const sql = sqlAttempt({ map: new Map() });
    // The session's `asked` fails a call of the handler once, with a cancellation it was owed.
    let owed = false;
    const db: typeof sql.db = {
      ...sql.db,
      transaction: (body) =>
        owed && !(owed = false) ? Promise.reject(new restate.CancelledError()) : sql.db.transaction(body),
    };
    const database = new SqlKvDatabase(db);
    await sql.end(async () => {
      await database.exec('CREATE TABLE t (n INTEGER)');
      owed = true;
      await expect(database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (1)'))).rejects.toBeInstanceOf(
        restate.CancelledError,
      );
      await database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (2)'));
      expect(await database.all('SELECT n FROM t')).toEqual([{ n: 2 }]);
    });
  });
});

const bank = restate.sessionObject({ name: 'pi_retry_bank', handlers: {} });

describe("pi's writes", () => {
  it('[T-16] are all in transactions, its migrations at open included: no statement runs outside one, on a fresh key or after', async () => {
    const models = createModels();
    const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller' }] });
    const reply: Parameters<typeof faux.setResponses>[0][number] = async () => {
      faux.appendResponses([reply]);
      return say('Hello');
    };
    faux.setResponses([reply]);
    models.setProvider(faux.provider);
    const pi = withPi({ models, agent: { model: { provider: 'teller', modelId: 'teller' } } });
    const object = objectOf(bank, async () => undefined);
    // The adapter's own statements, outside a transaction: a transaction's are its executor's.
    const run = vi.spyOn(SqlKvDatabase.prototype, 'run');
    const exec = vi.spyOn(SqlKvDatabase.prototype, 'exec');
    const transaction = vi.spyOn(SqlKvDatabase.prototype, 'transaction');
    try {
      // On a fresh key, opening pi's storage migrates it: one transaction, one commit.
      let commits = 0;
      await object.run('open', (ctx) => openSqlKvStorage(ctx.db), { onSync: async () => void commits++ }).result;
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(commits).toBe(1);
      expect(await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Hi'))).result).toBe('Hello');
      expect(await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hi again'))).result).toBe('Hello');
      expect(run).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
      exec.mockRestore();
      transaction.mockRestore();
    }
  });
});

/** pi models `teller/teller`: the first request fails as a provider's outage does, every later one says Hello. */
function failingFirst() {
  const asked = { requests: 0 };
  const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (): Promise<AssistantMessage> => {
    faux.appendResponses([reply]);
    return ++asked.requests === 1 ? unavailable('503 Service Unavailable') : say('Hello');
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, asked };
}

type Task = { kind: string; state: { status: string; until?: number; checkpoint?: { phase?: string } } };

/** pi-durable's task records in the key's database: each JSON value with a `state` and a `kind`, in any column. */
function tasksIn(rows: unknown): Task[] {
  const found: Task[] = [];
  const visit = (v: unknown) => {
    if (typeof v === 'string' && (v.startsWith('{') || v.startsWith('['))) {
      try {
        visit(JSON.parse(v));
      } catch {
        // Not JSON.
      }
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') {
      const t = v as Partial<Task>;
      if (typeof t.kind === 'string' && t.state && typeof t.state === 'object') found.push(t as Task);
      else Object.values(v).forEach(visit);
    }
  };
  visit(rows);
  return found;
}

/**
 * A turn whose first model request fails, so that pi stores the failure and waits `delay` ms to ask again. The
 * invocation is cancelled, or its attempt ends, `after` ms into the wait. After a cancellation the next invocation
 * starts once the first attempt's function has settled, as the key's next writer would. After an end the next attempt
 * starts at once, while the first attempt's function still waits out pi's backoff, as Restate starts the next
 * attempt of a shut-down one: each attempt is a database of its own here, and the ended one's session is closed.
 * What was stored, how the first attempt's function ended, when the next attempt started, and how long it took to
 * answer.
 */
async function duringRetryWait(how: 'cancel' | 'end', delay: number, after: number) {
  const { models, asked } = failingFirst();
  const pi = withPi({
    models,
    agent: { model: { provider: 'teller', modelId: 'teller' } },
    settings: { retry: { baseDelayMs: delay, maxAgentDelayMs: delay } },
  });
  const chat = (message: string) => (ctx: restate.SessionContext) => pi(ctx, ({ ask }) => ask(message));
  const object = objectOf(bank, async () => undefined);
  const first = object.run('inv1', chat('Hi'));
  const answering = first.result.then(
    () => undefined,
    (error: unknown) => error,
  );
  // The request failed, and pi waits to ask again.
  while (asked.requests < 1) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, after));
  const tasks = tasksIn(
    await object.read(async (ctx) => ctx.db.query('SELECT * FROM restate_pi_tasks').catch(() => [])),
  );
  const stored = tasks.find((t) => t.state.status === 'sleeping' && t.state.checkpoint?.phase === 'retry');
  const cut = Date.now();
  let failed: unknown;
  if (how === 'cancel') {
    first.cancel();
    failed = await Promise.race([answering, never(5000)]);
  } else first.kill();
  const started = Date.now();
  const answer = await object.run(how === 'cancel' ? 'inv2' : 'inv1', chat(how === 'cancel' ? 'Hello' : 'Hi')).result;
  const answered = Date.now() - started;
  if (how === 'end') failed = await Promise.race([answering, never(5000)]);
  return { stored, cut, failed, started, answer, answered };
}

describe('a model request that failed, and the wait before pi asks again', () => {
  it.each(['cancel', 'end'] as const)(
    'is stored before the wait, with its deadline, and a turn cut during it ends, and the next one answers: %s',
    async (how) => {
      const { stored, cut, failed, answer } = await duringRetryWait(how, 1500, 300);
      // A reader of the key's database sees the retry and when it is due, while the attempt still waits.
      expect(stored).toBeDefined();
      expect(stored!.state.until).toBeTypeOf('number');
      expect(stored!.state.until! - cut).toBeGreaterThan(0);
      expect(stored!.state.until! - cut).toBeLessThanOrEqual(1500);
      // Nothing hung. The wait is pi's own, outside any scope: the function settles when pi next touches the
      // database or opens a request's scope, after the wait (C-11, S-13), and a cancelled one as cancelled.
      expect(failed).not.toBe('stuck');
      expect(how === 'cancel' ? failed instanceof restate.CancelledError : failed !== undefined).toBe(true);
      expect(answer).toBe('Hello');
    },
  );

  it('waits in the next attempt only what is left of the wait', async () => {
    // The attempt ends 2 s into a wait of 4 s, and the next attempt starts at once, while the first one's function
    // still waits. The next attempt asks again when the stored deadline comes, about 2 s after it started: not at
    // once, and not after a wait of its own from the start.
    const { stored, started, answer, answered } = await duringRetryWait('end', 4000, 2000);
    expect(answer).toBe('Hello');
    const left = stored!.state.until! - started;
    // The premise: about 2 s of the wait were left when the next attempt started.
    expect(left).toBeGreaterThan(1500);
    expect(left).toBeLessThan(2500);
    expect(answered).toBeGreaterThan(left - 300);
    expect(answered).toBeLessThan(left + 700);
  }, 15_000);
});
