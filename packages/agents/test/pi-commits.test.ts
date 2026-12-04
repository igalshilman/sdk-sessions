// pi's commits (src/pi/storage.ts), each a transaction of the session: the
// adapter over a session of its own, and pi's chat, without a Restate server.
// A commit is one `ctx.run` of the attempt (`onSync`).
import * as restate from '@restatedev/sessions';
import { chatHandler, tool } from '@restatedev/agents';
import { z } from 'zod';
import { defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import * as pi from '@restatedev/agents/pi';
import { SqlKvDatabase } from '@restatedev/agents/pi/storage';
import type { SqliteExecutor } from '@earendil-works/pi-durable/storage/sqlite';
import { describe, expect, it, vi } from 'vitest';
import { callTools, fakeProvider, say, textOf, unavailable } from './fakes/pi.ts';
import { handlerOf, sqlAttempt, withoutIds } from './support.ts';

/** What the model does next: by the last message, as the test sets it. */
const script = vi.hoisted(() => ({ respond: undefined as undefined | ((last: string, role: string) => unknown) }));

vi.mock('@earendil-works/pi-ai/providers/all', () => ({
  builtinProviders: () => [
    fakeProvider('openai', 'gpt-6-sol', ({ messages }) => {
      const last = messages.at(-1)!;
      return (script.respond?.(textOf(last.content), last.role) ?? say('ok')) as ReturnType<typeof say>;
    }),
  ],
}));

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

/** The adapter over a fresh session: `commits` counts the session's real commits. */
function adapter() {
  const map = new Map<string, Uint8Array>();
  const counted = { commits: 0 };
  const sql = sqlAttempt({
    map,
    onSync: async () => {
      counted.commits++;
    },
  });
  const database = new SqlKvDatabase(sql.db);
  const run = <T>(body: (d: SqlKvDatabase) => Promise<T>) => sql.end(() => body(database));
  return { sql, database, counted, run };
}

describe("the adapter's commits", () => {
  it('writes each pi commit as a commit of the session, and tells its afterCommit once it is written', async () => {
    const { database, counted, run } = adapter();
    const told: number[] = [];
    await run(async () => {
      await database.exec('CREATE TABLE t (n INTEGER)');
      await database.run('INSERT INTO t VALUES (?)', 0);
      counted.commits = 0;
      for (const n of [1, 2, 3]) {
        database.afterCommit = async () => void told.push(counted.commits * 100 + n);
        await database.transaction(async (tx) => tx.run('INSERT INTO t VALUES (?)', n));
      }
      expect(counted.commits).toBe(3);
      // Each after its own commit, in order.
      expect(told).toEqual([101, 202, 303]);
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
    const told: string[] = [];
    await run(async () => {
      await database.exec('CREATE TABLE t (n INTEGER PRIMARY KEY)');
      counted.commits = 0;
      const commit = (name: string, body: (tx: SqliteExecutor) => Promise<unknown>) => {
        database.afterCommit = async () => void told.push(name);
        return database.transaction(body);
      };
      await commit('one', async (tx) => tx.run('INSERT INTO t VALUES (1)'));
      await commit('two', async (tx) => {
        await tx.run('INSERT INTO t VALUES (2)');
        await tx.run('INSERT INTO t VALUES (3)');
      });
      await expect(commit('failing', failing)).rejects.toThrow(error);
      await commit('after', async (tx) => tx.run('INSERT INTO t VALUES (9)'));
      // The failed one's rows are gone, the others' stay; the failed one is not written, nor told.
      expect(await database.all('SELECT n FROM t ORDER BY n')).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 9 }]);
      expect(counted.commits).toBe(3);
      expect(told).toEqual(['one', 'two', 'after']);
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

/**
 * The adapter over a session on `map` that records its sends, whose `onCommit` sends and then, for the commit
 * numbered `failing`, throws. It runs `count` pi commits: each inserts its own row.
 */
async function sending(map: Map<string, Uint8Array>, failing: number | undefined, count = 3) {
  const sent: number[] = [];
  const sql = sqlAttempt({
    map,
    send: (s) => sent.push(JSON.parse(new TextDecoder().decode(s.parameter)) as number),
  });
  const database = new SqlKvDatabase(sql.db);
  let calls = 0;
  database.onCommit = async (tx) => {
    const n = ++calls;
    tx.send({ service: 'svc', key: 'k', handler: 'taken', input: n });
    if (n === failing) throw new Error('the copy failed after its send');
  };
  const outcomes: string[] = [];
  await sql.end(async () => {
    await database.exec('CREATE TABLE IF NOT EXISTS t (n INTEGER)');
    for (let i = 1; i <= count; i++) {
      outcomes.push(
        await database
          .transaction(async (tx) => tx.run('INSERT INTO t VALUES (?)', i))
          .then(
            () => 'done',
            (e: unknown) => String(e).replace(/^Error: /, ''),
          ),
      );
    }
  });
  const read = sqlAttempt({ map, key: 'k', id: 'read', shared: true });
  const rows = await read.end(async () => (await read.ctx.db.values('SELECT n FROM t ORDER BY n')).map((r) => r[0]));
  return { sent, rows, outcomes };
}

describe('the sends of a pi commit', () => {
  it('are made for every commit that stays', async () => {
    const { sent, rows, outcomes } = await sending(new Map(), undefined);
    expect({ sent, rows, outcomes }).toEqual({ sent: [1, 2, 3], rows: [1, 2, 3], outcomes: ['done', 'done', 'done'] });
  });

  it('are not made for a commit that failed after sending: only that commit is undone', async () => {
    const { sent, rows, outcomes } = await sending(new Map(), 2);
    expect({ sent, rows }).toEqual({ sent: [1, 3], rows: [1, 3] });
    expect(outcomes[1]).toMatch(/failed after its send/);
  });
});

/** A turn of `steps` model requests, a tool call each but the last: `t` writes to ctx.db as it runs. */
function steps(count: number, parallel = 1) {
  let asked = 0;
  script.respond = (_last, role) => {
    if (role !== 'toolResult' && role !== 'user') return say('ok');
    return ++asked < count
      ? callTools(
          Array.from({ length: parallel }, (_, i) => [`t${i + 1}`, { n: asked }] as [string, { n: number }]),
          'On it.',
        )
      : say('Done');
  };
}

/** A tool `name` that writes a row, reads the rows, and says how the durable state looked as it started. */
function tools(
  names: string[],
  seen: { durable: number[]; own: number[] },
  durable: () => Promise<number>,
  ctxOf: () => restate.SessionContext,
) {
  return names.map((name) =>
    tool({
      name,
      description: `tool ${name}`,
      input: z.object({ n: z.number().optional() }),
      run: async (input) => {
        // Before the tool does anything: what pi committed so far is stored.
        seen.durable.push(await durable());
        const ctx = ctxOf();
        await ctx.db.execute('CREATE TABLE IF NOT EXISTS mine (name TEXT, n INTEGER)');
        await ctx.db.execute('INSERT INTO mine VALUES (?, ?)', [name, input.n ?? 0]);
        const rows = await ctx.db.values('SELECT count(*) FROM mine');
        seen.own.push(Number(rows[0]![0]));
        return `${name} done`;
      },
    }),
  );
}

/** A turn over a database of its own, with tools that use ctx.db. */
async function chatTurn(steps_: number, names: string[]) {
  const map = new Map<string, Uint8Array>();
  let commitsMade = 0;
  const seen = { durable: [] as number[], own: [] as number[] };
  steps(steps_, names.length);
  let ctx: restate.SessionContext | undefined;
  const sql = sqlAttempt({
    map,
    key: 'turn',
    id: 'inv1',
    onSync: async () => void commitsMade++,
  });
  // What is stored, as a reader of the database sees it: pi's entries.
  const durable = async () => {
    const read = sqlAttempt({ map, key: 'turn', id: `read${Math.random()}`, shared: true });
    return read.end(async () => {
      try {
        return Number((await read.ctx.db.values('SELECT count(*) FROM restate_pi_entries'))[0]![0]);
      } catch {
        return 0;
      }
    });
  };
  const chat = pi.chat((c) => {
    ctx = c;
    return { tools: tools(names, seen, durable, () => ctx!) };
  });
  const answer = await sql.end(() => handlerOf(chat)(sql.ctx, 'go'));
  // What the tools wrote, and what pi stored in the end.
  const after = sqlAttempt({ map, key: 'turn', id: 'after', shared: true });
  const rows = await after.end(() => after.ctx.db.values('SELECT name, n FROM mine ORDER BY rowid'));
  return { answer, rows, seen, commitsMade, entries: await durable() };
}

describe('pi chat', () => {
  it('answers a turn whose tools use ctx.db, which sees their writes', async () => {
    const { answer, rows, seen } = await chatTurn(3, ['t1']);
    expect(answer).toBe('Done');
    expect(rows).toEqual([
      ['t1', 1],
      ['t1', 2],
    ]);
    expect(seen.own).toEqual([1, 2]);
  });

  it('stores before each tool starts every commit of pi that was done before it', async () => {
    const { seen, entries } = await chatTurn(4, ['t1']);
    // Each tool started with more entries stored than the one before: the request's reply, and its call.
    expect(seen.durable).toHaveLength(3);
    for (let i = 1; i < seen.durable.length; i++) expect(seen.durable[i]!).toBeGreaterThan(seen.durable[i - 1]!);
    expect(seen.durable[0]!).toBeGreaterThanOrEqual(2); // the prompt and the reply, at least
    expect(entries).toBeGreaterThan(seen.durable.at(-1)!);
  });

  it('runs tools in parallel, each with the state stored before it, and answers', async () => {
    const { answer, rows } = await chatTurn(3, ['t1', 't2', 't3']);
    expect(answer).toBe('Done');
    expect(rows.map(([name]) => String(name)).toSorted((a, b) => a.localeCompare(b))).toEqual([
      't1',
      't1',
      't2',
      't2',
      't3',
      't3',
    ]);
  });

  it('stores a turn of four requests whole: the answer, and the rows of its three tool calls', async () => {
    const mine = await chatTurn(4, ['t1']);
    expect(mine.answer).toBe('Done');
    expect(mine.rows).toHaveLength(3);
  });

  it('writes what work does between prompts through ctx.db, and what it stored by the next prompt', async () => {
    steps(1);
    const map = new Map<string, Uint8Array>();
    const sql = sqlAttempt({ map, key: 'work', id: 'inv1' });
    const handler = chatHandler((ctx) =>
      pi.withPi(ctx, {}, async (session) => {
        const first = await session.prompt('one');
        await ctx.db.execute('CREATE TABLE IF NOT EXISTS gap (n INTEGER)');
        await ctx.db.execute('INSERT INTO gap VALUES (1)');
        const second = await session.prompt('two');
        await ctx.db.execute('INSERT INTO gap VALUES (2)');
        const rows = await ctx.db.values('SELECT n FROM gap ORDER BY n');
        return `${first}|${second}|${rows.map((r) => r[0]).join(',')}`;
      }),
    );
    expect(await sql.end(() => handlerOf(handler)(sql.ctx, 'start'))).toBe('Done|Done|1,2');
  });

  it('fails the attempt, whatever it was doing, when a commit of the state cannot be written', async () => {
    steps(3);
    const map = new Map<string, Uint8Array>();
    const fence = { closed: false };
    // The second model request closes the fence: the state is no longer writable from then on.
    let requests = 0;
    const base = script.respond!;
    script.respond = (last, role) => {
      if (++requests === 2) fence.closed = true;
      return base(last, role);
    };
    const sql = sqlAttempt({ map, fence, key: 'fenced', id: 'inv1' });
    const chat = pi.chat({ tools: [tool({ name: 't1', description: 'd', input: z.object({}), run: () => 'ok' })] });
    const failed = await sql
      .end(() => handlerOf(chat)(sql.ctx, 'go'))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failed).toBeInstanceOf(Error);
    // Whatever the session says of a write it could not store.
    expect(String(failed)).toMatch(/fenced|Session failed/);
  });
});

/**
 * A tool that cancels the invocation (or ends its attempt) and returns at once, so that the cancellation or the
 * end lands as pi commits its result. The first invocation's failure, the second's answer, and the conversation's
 * parts.
 */
async function landed(how: 'cancel' | 'end') {
  script.respond = (last, role) =>
    role !== 'toolResult' && /move/.test(last)
      ? callTools([['transfer', { from: 1, to: 2, amount: 5 }]])
      : say('Hello');
  const map = new Map<string, Uint8Array>();
  const fence = { closed: false };
  const attempts: ReturnType<typeof sqlAttempt>[] = [];
  const transfer = tool({
    name: 'transfer',
    description: 'Move money.',
    input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
    run: () => {
      if (fence.closed) return 'moved 5 from account 1 to account 2';
      if (how === 'cancel') attempts[0]!.cancel();
      else {
        fence.closed = true;
        attempts[0]!.abort();
      }
      return 'moved 5 from account 1 to account 2';
    },
  });
  const handler = handlerOf(pi.chat({ tools: [transfer] }));
  const first = sqlAttempt({ map, fence, key: 'landed', id: 'inv1' });
  attempts.push(first);
  const failed = await first
    .end(() => handler(first.ctx, 'Please move 5 from 1 to 2'))
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  fence.closed = false;
  const second = sqlAttempt({ map, key: 'landed', id: how === 'cancel' ? 'inv2' : 'inv1' });
  const answer = await second.end(() => handler(second.ctx, how === 'cancel' ? 'Hello' : 'Please move 5 from 1 to 2'));
  const read = sqlAttempt({ map, key: 'landed', id: 'read', shared: true });
  const page = await read.end(() => pi.messages()(read.view, {}));
  return { failed, answer, parts: withoutIds(page.messages.map((m) => m.parts)) };
}

const MOVE = { type: 'tool', name: 'transfer', input: { from: 1, to: 2, amount: 5 } };
const STOPPED = 'Cancelled: the turn was stopped before it finished.';
/** The cancelled turn, its tool call stopped, and the next invocation's turn. */
const LANDED_CANCEL = [
  [{ type: 'text', text: 'Please move 5 from 1 to 2' }],
  [{ ...MOVE, output: STOPPED, error: true }],
  [{ type: 'text', text: STOPPED }],
  [{ type: 'text', text: 'Hello' }],
  [{ type: 'text', text: 'Hello' }],
];
/** One turn: the tool's result, kept, and the answer. */
const LANDED_END = [
  [{ type: 'text', text: 'Please move 5 from 1 to 2' }],
  [{ ...MOVE, output: 'moved 5 from account 1 to account 2' }],
  [{ type: 'text', text: 'Hello' }],
];

describe('pi chat, cancelled or ended as a tool returns', () => {
  it('fails with the cancellation, and the next invocation answers', async () => {
    const { failed, answer, parts } = await landed('cancel');
    expect(failed).toBeInstanceOf(restate.CancelledError);
    expect(answer).toBe('Hello');
    expect(parts).toEqual(LANDED_CANCEL);
  });

  it("fails with the attempt's end, and the next attempt goes on to the answer", async () => {
    const { failed, answer, parts } = await landed('end');
    expect(String(failed)).toMatch(/attempt|ended/i);
    expect(answer).toBe('Hello');
    expect(parts).toEqual(LANDED_END);
  });
});

/** A tool of pi's own that is not replayable (as a coding tool): it counts its runs. */
function oneShot(runs: string[], returned?: () => void) {
  return defineTool({
    name: 'edit',
    description: 'Edit a file.',
    parameters: obj({}),
    execute: async (_args, api) => {
      runs.push(api.callId);
      if (runs.length === 1) returned?.();
      return { output: [{ type: 'text', text: 'edited' }] };
    },
  });
}

/**
 * A turn whose first request calls the non-replayable `edit`, and whose first attempt dies `when`: as the tool
 * returns, before anything of pi's is stored after it, or as the model's second request starts. What the retried
 * attempt of the same invocation does.
 */
async function diedAfterTool(when: 'as the tool returns' | 'as the next request starts') {
  const runs: string[] = [];
  const map = new Map<string, Uint8Array>();
  const fence = { closed: false };
  const attempts: ReturnType<typeof sqlAttempt>[] = [];
  const dies = () => {
    fence.closed = true;
    attempts[0]!.abort();
  };
  let requests = 0;
  script.respond = (_last, role) => {
    requests++;
    if (role !== 'toolResult') return callTools([['edit', {}]]);
    if (requests === 2 && when === 'as the next request starts') dies();
    return say('finished');
  };
  const handler = handlerOf(pi.chat({ tools: [oneShot(runs, when === 'as the tool returns' ? dies : undefined)] }));
  const first = sqlAttempt({ map, fence, key: 'died', id: 'inv1' });
  attempts.push(first);
  const failed = await first
    .end(() => handler(first.ctx, 'edit it'))
    .then(
      () => 'answered',
      (error: unknown) => String(error),
    );
  fence.closed = false;
  const next = sqlAttempt({ map, key: 'died', id: 'inv1' });
  const answer = await next.end(() => handler(next.ctx, 'edit it'));
  const read = sqlAttempt({ map, key: 'died', id: 'read', shared: true });
  const page = await read.end(() => pi.messages()(read.view, {}));
  return { failed, answer, runs: runs.length, parts: withoutIds(page.messages.map((m) => m.parts)) };
}

const INTERRUPTED = '<harness>\n[error] Tool edit was interrupted and may have partially run\n</harness>';
const turn = (output: string, error?: true) => [
  [{ type: 'text', text: 'edit it' }],
  [{ type: 'tool', name: 'edit', input: {}, output, ...(error ? { error } : {}) }],
  [{ type: 'text', text: 'finished' }],
];

describe('a non-replayable tool that finished, with the attempt dying after it', () => {
  // The commit of the result is lost with the attempt, the tool is not run again, and the model is told that it
  // was interrupted.
  it('is not run again, and the model is told it was interrupted', async () => {
    const died = await diedAfterTool('as the tool returns');
    expect(died.failed).toMatch(/attempt ended/);
    expect(died.runs).toBe(1);
    expect(died.answer).toBe('finished');
    expect(died.parts).toEqual(turn(INTERRUPTED, true));
  });

  it('keeps its result once the next request has started', async () => {
    const died = await diedAfterTool('as the next request starts');
    expect(died.runs).toBe(1);
    expect(died.answer).toBe('finished');
    expect(died.parts).toEqual(turn('edited'));
  });
});

/** pi-durable's task records in the key's database: each JSON value with a `state` and a `kind`, in any column. */
async function storedTasks(map: Map<string, Uint8Array>, key: string) {
  const read = sqlAttempt({ map, key, id: `r${Math.random()}`, shared: true });
  const rows = await read.end(async () => {
    try {
      return await read.ctx.db.query<Record<string, unknown>>('SELECT * FROM restate_pi_tasks');
    } catch {
      return [];
    }
  });
  type Task = { kind: string; state: { status: string; until?: number; checkpoint?: { phase?: string } } };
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

/** The retry that pi stored for a failed request: its deadline, if one is stored. */
const retryOf = (tasks: Awaited<ReturnType<typeof storedTasks>>) =>
  tasks.find((t) => t.state.status === 'sleeping' && t.state.checkpoint?.phase === 'retry');

/**
 * A turn whose first model request fails (a provider's outage), so that pi stores the failure and waits `delay` ms to
 * ask again. The invocation is cancelled, or its attempt ends, `after` ms into the wait. What was stored then, how
 * long the first attempt took to end, and how long the next one took to answer.
 */
async function duringRetryWait(how: 'cancel' | 'end', delay: number, after: number) {
  const map = new Map<string, Uint8Array>();
  const fence = { closed: false };
  const asked = { requests: 0 };
  script.respond = (_last, _role) => (++asked.requests === 1 ? unavailable('503 Service Unavailable') : say('Hello'));
  const handler = handlerOf(pi.chat({ retry: { baseDelayMs: delay, maxAgentDelayMs: delay } }));
  const first = sqlAttempt({ map, fence, key: 'wait', id: 'inv1' });
  const answering = first
    .end(() => handler(first.ctx, 'Hi'))
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  // The request failed, and pi waits to ask again.
  while (asked.requests < 1) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, after));
  const stored = retryOf(await storedTasks(map, 'wait'));
  const cut = Date.now();
  if (how === 'cancel') first.cancel();
  else {
    fence.closed = true;
    first.abort();
  }
  const failed = await Promise.race([answering, never(5000)]);
  const ended = Date.now() - cut;
  fence.closed = false;
  const next = sqlAttempt({ map, key: 'wait', id: how === 'cancel' ? 'inv2' : 'inv1' });
  const started = Date.now();
  const answer = await next.end(() => handler(next.ctx, how === 'cancel' ? 'Hello' : 'Hi'));
  const answered = Date.now() - started;
  const read = sqlAttempt({ map, key: 'wait', id: 'read', shared: true });
  const page = await read.end(() => pi.messages()(read.view, {}));
  const parts = withoutIds(page.messages.map((m) => m.parts));
  return { stored, cut, failed, ended, started, answer, answered, parts };
}

describe('a model request that failed, and the wait before pi asks again', () => {
  it.each(['cancel', 'end'] as const)(
    'is stored before the wait, with its deadline, and the attempt ends at once when cut during it: %s',
    async (how) => {
      const { stored, cut, failed, ended, answer } = await duringRetryWait(how, 1500, 300);
      // A reader of the key's database sees the retry and when it is due, while the attempt still waits.
      expect(stored).toBeDefined();
      expect(stored!.state.until).toBeTypeOf('number');
      expect(stored!.state.until! - cut).toBeGreaterThan(0);
      expect(stored!.state.until! - cut).toBeLessThanOrEqual(1500);
      // Nothing hung: the handler settled at once.
      expect(failed).not.toBe('stuck');
      expect(ended).toBeLessThan(1000);
      expect(how === 'cancel' ? failed instanceof restate.CancelledError : true).toBe(true);
      expect(answer).toBe('Hello');
    },
  );

  it('waits in the next attempt only what is left of the wait', async () => {
    // The attempt ends 2 s into a wait of 4 s: the next attempt asks again when the stored deadline comes, about 2 s
    // later, not after a wait of its own from the start.
    const { stored, started, answer, answered } = await duringRetryWait('end', 4000, 2000);
    expect(answer).toBe('Hello');
    // What was left of the wait as the next attempt started.
    const left = stored!.state.until! - started;
    expect(left).toBeLessThan(2500);
    expect(answered).toBeLessThan(3200);
    expect(answered).toBeGreaterThan(left - 300);
  });
});
