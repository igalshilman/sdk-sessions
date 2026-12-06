# Tools

This page shows how to write a tool for an agent on a session object: one
that calls another service exactly once across retries, one that works for a
long time, one that waits and lets the invocation suspend, one that waits for
a person's decision, and one that stops when the turn is cancelled, in pi.

## Calling another service

A retried attempt runs from its first line, so a tool call can run again.
Give the call an idempotency key built from `ctx.request.id` and the tool
call's id: the request id is the same on every attempt, and the call id tells
two calls of one turn apart. A call made again with the same key reaches the
same invocation and gets its result
([calls and sends](../sessions/calls-and-sends.md#on-a-retry)), but for a
workflow's `run` ([below](#waiting-for-a-person)).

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

## Waiting for a person

A tool that waits for a person's decision is a tool waiting on another
service: the decision is a workflow's durable promise, which the person
resolves with `decide`, and the tool awaits a shared handler that waits for
it. Each approval is one workflow, keyed by the tool call:

<!-- from: packages/examples/docs/tools-approval.ts#approvals -->

```ts
export const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    // A workflow declares a `run`; this one is never invoked.
    run: async () => {},
    // Waits for the decision. A shared handler: a call made again with the same key gets the same answer.
    decision: async (ctx: restate.WorkflowSharedContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    // A person decides: "approved", or "rejected: <why>".
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});
```

The tool awaits `decision` in `ctx.suspendable`, so the turn suspends until
the person decides, holding no process; the resumed turn makes the same
keyed call and gets the decision:

<!-- from: packages/examples/docs/tools-approval.ts#tool -->

```ts
export const requestApproval = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'request_approval',
    description: 'Ask a supervisor to approve a transfer. Returns "approved" or "rejected: <why>".',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (request, { callId }) => {
      // One approval per tool call: the same key on every attempt, as the workflow's key and the call's.
      const key = `${ctx.request.id}:${callId}`;
      const decision = await ctx.suspendable(() => ctx.rpc(approvals, key, { idempotencyKey: key }).decision(request));
      return { output: [{ type: 'text', text: decision }] };
    },
  });
```

Each approval that waits is an invocation of `approvals/<key>/decision`
that has not completed (Restate's invocations list shows it); the person
answers with `decide` on that key. Do not await the workflow's `run`
instead: `run` runs once per key, and the resumed turn's call of it fails
with "the workflow method was already invoked", which the model then gets
as the tool's result in place of the decision.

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
not end the turn or the invocation, and Restate never sees it. A tool may
also return a result with `isError: true` and the text it chooses.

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
- [A-47](../semantics.md#pi-earendil-workspi-durable-read-at-180-peerdependencies-allows-180): a tool that throws.
- [A-32](../semantics.md#authors-and-model-providers): the idempotency key is
  the author's.
- [A-9](../semantics.md#restate): a workflow's `run` cannot be called again
  by key.
- [S-25 to S-28](../semantics.md#suspension),
  [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.suspendable`
  and keyed calls.
