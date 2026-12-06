// Where Restate's attempt record puts a handler's commits relative to its
// spans (`ctx.span`), against a real Restate server: a statement on `ctx.db`
// inside a span, a transaction inside a span, a read inside a span and a
// statement after it, a statement a span starts and does not await, a text of
// several statements in one call, the same on a database beside the object's
// own; and the commit of the object's schema on a key's first invocation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { call, events, invocationOf, serve, skip } from './restate.ts';

const spanned = restate.sessionObject({
  name: 'SpanCommits',
  schema: ['CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL)'],
  handlers: {
    /** A statement in a span `record`, a transaction in a span `confirm`. */
    place: async (ctx: restate.SessionContext) => {
      const id = ctx.request.id;
      await ctx.span('record', () => ctx.db.execute("INSERT INTO orders (id, status) VALUES (?, 'placed')", [id]));
      await ctx.span('confirm', () =>
        ctx.db.transaction(async (tx) => {
          await tx.execute("UPDATE orders SET status = 'paid' WHERE id = ?", [id]);
        }),
      );
      return 'paid';
    },
    /** A read in a span `look`, which commits nothing, then a statement outside any span. */
    look: async (ctx: restate.SessionContext) => {
      await ctx.span('look', () => ctx.db.query('SELECT id FROM orders'));
      await ctx.db.execute("INSERT INTO orders (id, status) VALUES (?, 'looked')", [ctx.request.id]);
      return 'looked';
    },
    /** A statement started in a span `late`, which ends before the statement does; the handler awaits it after. */
    late: async (ctx: restate.SessionContext) => {
      let statement: Promise<void> | undefined;
      await ctx.span('late', async () => {
        statement = ctx.db.execute("INSERT INTO orders (id, status) VALUES (?, 'late')", [ctx.request.id]);
      });
      await statement;
      return 'late';
    },
    /** A text of two statements in one call, in a span `batch`: both rows land. */
    batch: async (ctx: restate.SessionContext) => {
      const id = ctx.request.id;
      await ctx.span('batch', () =>
        ctx.db.execute(
          `INSERT INTO orders (id, status) VALUES ('${id}/a', 'batched'); INSERT INTO orders (id, status) VALUES ('${id}/b', 'batched')`,
        ),
      );
      const rows = await ctx.db.query<{ n: number }>("SELECT count(*) AS n FROM orders WHERE id LIKE ? || '/%'", [id]);
      return rows[0]!.n;
    },
    /** On the database `notes` beside the object's: a statement in no span, then one in `jot`, a transaction in `file`. */
    beside: async (ctx: restate.SessionContext) => {
      const notes = database(ctx.db, 'notes');
      await notes.execute('CREATE TABLE IF NOT EXISTS notes (id TEXT NOT NULL)');
      await ctx.span('jot', () => notes.execute('INSERT INTO notes (id) VALUES (?)', [ctx.request.id]));
      await ctx.span('file', () =>
        notes.transaction(async (tx) => {
          await tx.execute('INSERT INTO notes (id) VALUES (?)', [`${ctx.request.id}/filed`]);
        }),
      );
      return 'noted';
    },
  },
});

/**
 * The span starts and commits of invocation `id`'s record, in order: a span's start as `span <name>`, a commit as
 * `commit in <name>` of the span it is under, or `commit` under none.
 */
async function commitsOf(id: string): Promise<string[]> {
  const spans = new Map<number, string>();
  const seen: string[] = [];
  for (const event of await events(id)) {
    if (event.ty === 'SpanStarted') {
      spans.set(event.span_id as number, String(event.name));
      seen.push(`span ${String(event.name)}`);
    }
    if (event.ty === 'ActionRecorded' && event.kind === 'AtomicGroup') {
      const parent = event.parent_span_id as number | undefined;
      seen.push(parent ? `commit in ${spans.get(parent) ?? '?'}` : 'commit');
    }
  }
  return seen;
}

describe.skipIf(skip)("a handler's commits and its spans in Restate's record, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([spanned]));
  });
  afterAll(async () => {
    await close?.();
  });

  it("[S-39] a statement's commit outside a transaction, and a transaction's, are nested under the span they run in; a key's first invocation also commits the schema, under no span", async () => {
    expect((await call('SpanCommits/k1/place')).body).toBe('paid');
    const first = await invocationOf('SpanCommits', 'k1', 'place');
    // The schema's steps, which the attempt commits as it opens the database (here once `record` has started), the
    // statement in `record`, the transaction in `confirm`.
    expect(await commitsOf(first)).toEqual([
      'span record',
      'commit',
      'commit in record',
      'span confirm',
      'commit in confirm',
    ]);
    expect((await call('SpanCommits/k1/place')).body).toBe('paid');
    const second = await invocationOf('SpanCommits', 'k1', 'place');
    expect(await commitsOf(second)).toEqual(['span record', 'commit in record', 'span confirm', 'commit in confirm']);
  });

  it('[S-39] a read in a span commits nothing, and the statement after the span commits under none', async () => {
    expect((await call('SpanCommits/k1/look')).body).toBe('looked');
    expect(await commitsOf(await invocationOf('SpanCommits', 'k1', 'look'))).toEqual(['span look', 'commit']);
  });

  it('[S-39] a statement started in a span that ends before it commits is nested under that span, and the handler answers', async () => {
    expect((await call('SpanCommits/k1/late')).body).toBe('late');
    expect(await commitsOf(await invocationOf('SpanCommits', 'k1', 'late'))).toEqual(['span late', 'commit in late']);
  });

  it('[S-39] a text of several statements in one call, in a span, commits once, nested under the span', async () => {
    // On a key's second invocation: its first also commits the schema.
    expect((await call('SpanCommits/kb/batch')).body).toBe(2);
    expect((await call('SpanCommits/kb/batch')).body).toBe(2);
    expect(await commitsOf(await invocationOf('SpanCommits', 'kb', 'batch'))).toEqual([
      'span batch',
      'commit in batch',
    ]);
  });

  it("[S-39] on a database beside the object's, a statement's and a transaction's commit are nested under the span they run in", async () => {
    expect((await call('SpanCommits/k1/beside')).body).toBe('noted');
    expect(await commitsOf(await invocationOf('SpanCommits', 'k1', 'beside'))).toEqual([
      'commit',
      'span jot',
      'commit in jot',
      'span file',
      'commit in file',
    ]);
  });
});
