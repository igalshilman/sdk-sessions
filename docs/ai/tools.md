# Tools

This page shows how to write a tool for an agent on a session object: one
that calls another service exactly once across retries, one that works for a
long time, one that waits and lets the invocation suspend, and one that
stops when the turn is cancelled, in pi.

## Calling another service

A retried attempt runs from its first line, so a tool call can run again.
Give the call an idempotency key built from `ctx.request.id` and the tool
call's id: the request id is the same on every attempt, and the call id tells
two calls of one turn apart. A call made again with the same key reaches the
same invocation and gets its result
([calls and sends](../sessions/calls-and-sends.md#on-a-retry)).

The callee records the move once per invocation:

<!-- from: packages/examples/docs/tools-books.ts#books -->

```ts
export const books = restate.sessionObject({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      // The request id is the same on every attempt, so a retry finds this row.
      await ctx.db.execute('INSERT OR IGNORE INTO moves VALUES (?, ?, ?, ?)', [
        ctx.request.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return `moved ${move.amount} from account ${move.from} to account ${move.to}`;
    },
  },
  views: {
    // Reads only, beside the handlers: the moves recorded, one per invocation of `transfer`.
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
  },
});
```

pi: the call id is `callId`; `replay: 'safe'` makes a call a crash cut off
run again under that id.

<!-- from: packages/examples/docs/pi-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    // A call a crash cut off runs again under the same call id.
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
```

## Long work

A tool that works for minutes needs nothing written: every tool runs inside a
stoppable scope the integration opens, which keeps the attempt alive
([long work](../sessions/long-work.md#what-keeps-an-attempt-alive)). Hand the
framework's signal to the work, so a cancellation stops it:

<!-- from: packages/examples/docs/tools-work.ts#pi -->

```ts
// The model picks the URL: the tool fetches only from the hosts it names.
const HOSTS = new Set(['docs.restate.dev', 'en.wikipedia.org']);

const piReadPage = defineTool({
  name: 'read_page',
  description: 'Read a web page.',
  parameters: obj({ url: str() }),
  replay: 'safe',
  execute: async ({ url }, _api, context) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return { isError: true, output: [{ type: 'text', text: `Only https pages of ${[...HOSTS].join(', ')}.` }] };
    }
    const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
    return { output: [{ type: 'text', text: (await page.text()).slice(0, LIMIT) }] };
  },
});
```

## Waiting on another service

A tool whose call to another service takes long holds the process while it
waits, kept alive. Await the call in `ctx.suspendable` instead, as the
`transfer` tool above does: if nothing else keeps the attempt
alive (no other tool at work, no model request open, no database call
waiting), the invocation suspends on the call, holding no process
([long work](../sessions/long-work.md#what-suspends)). When the call answers:

- the next attempt resumes the turn and runs the tool call again under the
  same call id; the keyed call gets the callee's result;
- the model is not asked again for the reply that called the tool;
- what the tool did before its `ctx.suspendable` is done again.

A cancellation of a suspended invocation ends the turn, but the call it was
suspended on is not cancelled and runs to its end ([limits](limits.md)).

## Stopping

A cancellation aborts the signal pi hands the tool, `context.abortSignal`,
its third argument. A tool that ignores it runs to its end, kept alive; then
the turn ends cancelled. A tool need not pass the signal to its `ctx.rpc`
calls: a cancellation rejects and cancels the pending ones
([cancellation](../sessions/cancellation.md#how-a-cancellation-reaches-the-handler)).

## A tool that throws

pi answers a tool whose `execute` throws with an error result, and the run
goes on: the model sees the result, marked as an error, with the error's
message as its text, and answers. A `TerminalError` is no exception: it does
not end the turn or the invocation, and Restate never sees it. For a tool
whose failure the model should see, throw, or return a result with
`isError: true` and the text you choose. For a failure that must end the
turn, return the tool's result and decide in the closure after `ask`; a
cancellation is the other way to end a turn
([turns](turns.md#how-a-turn-ends)).

In short:

- the call id is `callId`, of the second argument;
- the tool gets its `ctx` from `tools: (ctx) => [...]`;
- each tool call is kept alive, and `ctx.suspendable` in it suspends;
- a call cut off by a crash runs again under the same id (`replay: 'safe'`);
  otherwise it is answered "interrupted";
- a throw, a `TerminalError` included, is an error result the model sees.

## Exactly

- [U-1, U-2, U-3, U-7](../semantics.md#5-suspension-in-a-turn): what keeps a turn
  alive and when it suspends.
- [C-4, C-6, C-7](../semantics.md#4-cancellation-of-a-turn): a tool
  cancelled.
- [T-14, T-17](../semantics.md#pi): a tool call cut off by a crash.
- [A-47](../semantics.md#pi-earendil-workspi-durable-read-at-170-peerdependencies-allows-170): a tool that throws.
- [A-32](../semantics.md#authors-and-model-providers): the idempotency key is
  the author's.
- [S-25 to S-28](../semantics.md#suspension),
  [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.suspendable`
  and keyed calls.
