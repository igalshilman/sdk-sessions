// Where Restate's attempt record puts a handler's commits relative to its
// spans (`ctx.span`), against a real Restate server: a statement on `ctx.db`
// inside a span, and a transaction inside a span; and the commit of the
// object's schema on a key's first invocation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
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

  it("a transaction's commit is nested under the span it runs in; a statement's outside a transaction is under none; a key's first invocation also commits the schema, under no span", async () => {
    expect((await call('SpanCommits/k1/place')).body).toBe('paid');
    const first = await invocationOf('SpanCommits', 'k1', 'place');
    // The schema's steps, which the attempt commits as it opens the database (here once `record` has started), the
    // statement in `record`, the transaction in `confirm`.
    expect(await commitsOf(first)).toEqual(['span record', 'commit', 'commit', 'span confirm', 'commit in confirm']);
    expect((await call('SpanCommits/k1/place')).body).toBe('paid');
    const second = await invocationOf('SpanCommits', 'k1', 'place');
    expect(await commitsOf(second)).toEqual(['span record', 'commit', 'span confirm', 'commit in confirm']);
  });
});
