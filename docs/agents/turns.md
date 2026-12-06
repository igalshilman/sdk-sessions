# Turns

This page says what a turn of an agent on a session object is, and how it
ends: answered, cut off by the attempt's end, cancelled, or failed by the
model. It says what the caller gets and what the history holds in each case,
and where pi and LangGraph differ.

## What a turn is

A turn is one `ask(message)`: it stores the message and runs the framework
until it answers it, then returns the answer's text.

- **Named by a request id.** The message is stored under the `requestId`
  given to `ask(message, { requestId })`, by default `ctx.request.id`, which
  is the same on every attempt of the invocation. A retried attempt finds the
  message and waits for its run instead of storing it again; that is why a
  turn needs an id at all. pi submits the message under that id; LangGraph
  gives it to the `HumanMessage` as its id.
- **One id, one turn.** In one attempt, a second `ask` under the same id gets
  the first's answer and its message is not stored: to ask again in one
  invocation, pass another `requestId`. Across attempts the same id is the
  retry. Across invocations an id the conversation holds returns that turn's
  answer, so an id of the caller's own makes a message idempotent
  ([pi](pi.md#the-request-id) and [LangGraph](langgraph.md#the-request-id)
  have the three scopes and an example with two turns). The id must be the same on every attempt: one made at random in
  the handler makes the retry a second turn of the same message.
- **One at a time per key.** Restate runs one handler invocation per key at a
  time, so a second message waits until the first turn has ended, its retries
  included. A view runs beside it. Inside an invocation, ask from one
  closure at a time, and one ask after the other: in pi the second of two
  asks made at once never settles if the first fails
  ([pi](pi.md#the-request-id)), and LangGraph runs two asks made at once on
  one thread as two runs at once ([LangGraph](langgraph.md#the-request-id)).
- **One conversation per key.** pi's root conversation, LangGraph's thread
  (`thread`, default `main`). A turn finds earlier turns as the framework
  stored them; in pi also the agent the conversation was created with
  ([pi](pi.md#the-agent-of-a-conversation)). For two conversations, use two
  keys.

A handler that reads the key, pi's `history` included, waits while a turn
runs or is suspended. A view does not; LangGraph's `history` can be one. A turn that records itself in a table of its
own, and two views: one that lists the turns while one runs, and one that
cancels a turn:

<!-- from: packages/examples/docs/turns-stop.ts#object -->

```ts
const assistant = restate.sessionObject({
  name: 'assistant',
  schema: ['CREATE TABLE turns (id TEXT PRIMARY KEY, message TEXT NOT NULL, answer TEXT)'],
  handlers: {
    chat: async (ctx, message: string) => {
      // Under the invocation id, the same on every attempt: a retry finds the row, and a view sees it at once.
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id, message) VALUES (?, ?)', [ctx.request.id, message]);
      const answer = await pi(ctx, ({ ask }) => ask(message));
      await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.request.id]);
      return answer;
    },
  },
  views: {
    // A view runs beside the turn; a handler (pi's `messages()` is read in one) waits for it.
    turns: (ctx) => ctx.db.query('SELECT id, message, answer FROM turns ORDER BY rowid'),
    // Only a turn of this key that has no answer yet: not any invocation id a caller names.
    stop: async (ctx, id: string) => {
      const open = await ctx.db.get('SELECT 1 FROM turns WHERE id = ? AND answer IS NULL', [id]);
      if (open === undefined) throw new restate.TerminalError(`no turn ${id} without an answer here`);
      ctx.cancel(id);
    },
  },
});
```

`stop` takes the id of the `chat` invocation to cancel, the one its handler
sees as `ctx.request.id` ([cancellation](../sessions/cancellation.md#example)),
and cancels it only if it is a turn of this key with no answer yet. The
caller learns the id by sending `chat` with Restate's `/send`, which answers
with it (`{"invocationId": "inv_…"}`), or from the `turns` view. A turn that
ended without an answer (cancelled, or failed) keeps its row with no
answer.

## How a turn ends

**Answered.** The caller gets the answer's text. The history holds the
message, the tool calls and their results, and the reply.

**The attempt dies** (the process crashes, or Restate shuts the attempt
down). Restate retries the invocation; the retry finds the message and
resumes the run from what was stored. A model reply that was stored is not
requested again. The caller waits and gets the answer of the same turn. A
model request that was cut off is requested again: pi counts it with its
model errors, and the fourth failure ends the turn unanswered; LangGraph
requests it again with no limit. A tool call that was running runs again
under the same call id: in pi if its tool is declared `replay: 'safe'`, and
is otherwise answered "interrupted"; in LangGraph always, unless its result
was stored (table below).

**Cancelled.** The model request or tool in flight is stopped, and the
invocation ends with `CancelledError`: the caller gets `[409] Cancelled`.
The history holds the message with no answer. The next message's first model request holds the
cancelled message before the new one. Exceptions:

- A cancellation that arrives after pi stored the answer, but before `ask`
  read it back: `ask`'s read takes it, and the invocation still ends
  cancelled. LangGraph's run returns its answer with no further read, and
  `ask` answers.
- A cancellation that arrives once `ask` has returned waits for the
  closure's next `ctx.db` call or `ctx.rpc`, which fails with it. A closure
  that makes none (or catches that failure) returns, and the caller gets the
  answer.
- A tool that ignores the stop signal runs to its end; in pi the turn ends
  cancelled after it, in LangGraph at once, the tool's function running on in
  the process.
- A cancellation of an invocation suspended on a tool's call ends the turn,
  but that call is not cancelled
  ([cancellation](../sessions/cancellation.md#a-cancellation-of-a-suspended-invocation)).

[Cancellation](../sessions/cancellation.md) has what a cancellation does to
a handler in general, and when one that arrives while the invocation waits
for a retry takes effect.

**The model fails.** pi retries the request inside the attempt, then ends
the turn: `ask` rejects with a `TerminalError`, which Restate does not retry,
and the caller gets that error. Its message names pi's reason only,
`unanswered: model_error`; the provider's message, which can echo what the
request carried, is on the turn's span (`withPi.ask`) in Restate's UI.
In LangGraph a model request error carrying an HTTP 4xx status other than 408,
409, 425 and 429 (or LangChain's `ContextOverflowError`, or LangGraph's
`GraphRecursionError`, `InvalidUpdateError` or `EmptyInputError`) ends the turn
with a `TerminalError` that names the error or status only ("request refused
(401)"), which Restate does not retry. Any other failure is
retryable: the attempt fails, Restate retries the invocation as its retry
policy says, and each retry resumes the run; this package sets no limit. The
provider's message is on the model request's span.

A turn another invocation left (killed, or cancelled while nothing could
stop it): pi aborts it before the next message, and its message stays, with
no reply; LangGraph answers its open tool calls with an error message ahead
of the next message. A turn an earlier attempt of the same invocation left
is resumed, whatever its request id.

## Where the two differ

|                                       | pi                                                                                  | LangGraph                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| History read in                       | a handler                                                                           | a handler or a view                                                                |
| A model request cut off               | requested again; counts with model errors, the 4th failure ends the turn unanswered | requested again, no limit                                                          |
| A tool call cut off                   | runs again, same call id, if `replay: 'safe'`; otherwise answered "interrupted"     | runs again, same call id                                                           |
| A model request fails                 | `TerminalError` after pi's retries                                                  | `TerminalError` if refused (a 4xx but 408, 409, 425, 429); else retried by Restate |
| Cancelled in a tool that ignores it   | the turn ends after the tool                                                        | the turn ends at once                                                              |
| Cancelled after the answer was stored | ends cancelled                                                                      | answers                                                                            |
| A turn another invocation left        | aborted; its message stays, with no reply                                           | its open tool calls answered with an error message                                 |
| `ctx.suspendable` in a tool           | suspends                                                                            | pauses the run's scope (put concurrent long work in `ctx.working`)                 |
| A turn's spans in Restate's UI        | a model request, a tool call (what the tool does under it)                          | a node, a model request, a tool call, side by side                                 |

## A turn cut off in a tool call, and resumed

```mermaid
sequenceDiagram
    participant C as caller
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    participant M as model
    participant B as books
    C->>R: chat "move 5 from 1 to 2"
    R->>A1: run chat
    A1->>A1: ask stores the message under its request id
    A1->>M: model request
    M-->>A1: tool call transfer, call id c1
    A1->>A1: the reply is stored
    A1->>B: transfer, key = request id + c1
    Note over A1: the process crashes
    R->>A2: retry chat
    A2->>A2: ask finds the message, resumes the run
    A2->>B: transfer again, same key
    B-->>A2: the first invocation's result
    A2->>M: model request with the tool's result
    M-->>A2: answer
    A2-->>R: answer
    R-->>C: answer
```

The same in pi and LangGraph. The reply that called the tool is not
requested again, and `books` runs once ([tools](tools.md)).

## Exactly

- [T-1 to T-9](../semantics.md#the-factory): a turn; [T-3](../semantics.md#the-factory): one request id, one turn.
- [T-12 to T-15](../semantics.md#pi), [T-21 to T-26](../semantics.md#langgraph):
  retries and failures per framework.
- [C-1, C-2, C-4 to C-11](../semantics.md#4-cancellation-of-a-turn): cancellation.
- [U-1 to U-5, U-7, U-8](../semantics.md#5-suspension-in-a-turn): suspension.
- [T-13, T-24, S-24](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
