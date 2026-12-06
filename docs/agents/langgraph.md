# LangGraph

This page shows how to run a LangGraph app on a session object with
`withLangGraph`: its turns, each under a request id, its history in a view,
its tools, and your own `invoke`. It also says what a crash, a retry and a
cancellation do to a LangGraph turn. The code on this page is one file you
can run,
[`packages/examples/docs/langgraph-teller.ts`](../../packages/examples/docs/langgraph-teller.ts);
its top comment has the commands. Once it runs and is registered:

```sh
curl localhost:8080/langgraph_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/langgraph_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/langgraph_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

In your project, install `@restatedev/agents` with `@restatedev/sessions` and
LangGraph's packages:

```sh
npm install @restatedev/agents @restatedev/sessions @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 @langchain/core@^1.4.0
```

Add the model provider you use (the example uses `@langchain/openai`) and
`zod` for tool schemas: `npm install @langchain/openai zod`. pi's packages
are not needed: each integration's framework is an optional peer of
`@restatedev/agents`.

Restate runs from its image, and the service is registered as in getting started
([run it](../getting-started.md#run-it)).

## The model's key

LangChain's model classes read their key from the environment of the
process that serves the session object, not from Restate: `ChatOpenAI`
reads `OPENAI_API_KEY`. Set it where you start the service:

```sh
OPENAI_API_KEY=… node docs/langgraph-teller.ts    # from packages/examples
```

A wrong key fails the model request with the provider's refusal (a 401),
which ends the invocation with a `TerminalError` ("the model request was
refused (401)"); Restate does not retry it. The provider's message is on the
model request's span in Restate's UI
([when things go wrong](#when-things-go-wrong)).

## Configure once

`withLangGraph({ app })` runs once, at module scope. It returns
`langgraph(ctx, closure)`, which you call in a handler or a view. `app`
builds the invocation's app with the checkpointer it is given. LangGraph
binds tools as the graph is built, so tools that need `ctx` are made here.

<!-- from: packages/examples/docs/langgraph-teller.ts#factory -->

```ts
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const tools = [transfer(ctx)];
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});
```

The checkpoints go to `ctx.db`, in tables `restate_langgraph_*`. Compile
with the checkpointer you are given: an app compiled with another, or none,
is used as it is, and LangGraph keeps the thread there (in memory, say,
where a retry does not find it), or refuses to read it without one
(`No checkpointer set`, an error Restate retries).

### How much a thread stores

The checkpointer `withLangGraph` gives the app keeps every checkpoint of the
thread (`history: 'all'`, LangGraph's own way), which is what time travel
needs: `getStateHistory`, and a run or an `updateState` from an earlier
checkpoint. A channel that stores its whole value at every step that writes
it, as `MessagesAnnotation`'s `messages` does, then stores the conversation
again at each step, so a long thread's storage in the key's database grows
with the square of its length: twice the turns, about four times the bytes.

`history: 'latest'` keeps only the thread's latest checkpoint, its pending
writes, and the earlier checkpoints its delta channels need to be rebuilt;
it drops the rest at each step, so the thread stores about its own size. It
gives up the history: earlier checkpoints are gone, so there is no time
travel and no fork from one. `ask`, retries and views work as with every
checkpoint kept. To use it, compile the app with a saver of your own on
`ctx.db` (the app is used as it is built, T-19):

```ts
import { SqlCheckpointSaver, withLangGraph } from '@restatedev/agents/langgraph';

const langgraph = withLangGraph({
  app: (ctx) => graph(ctx).compile({ checkpointer: new SqlCheckpointSaver(ctx.db, { history: 'latest' }) }),
});
```

## A turn

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
```

`ask(message)` runs the thread with a `HumanMessage` whose id is the
request id and returns the text of the run's last message. A retried attempt
finds that message in the thread: if its run finished, it returns its
answer without running; if the run was cut off, it resumes it from its last
stored step.

In Restate's UI (the invocation's page, Waterfall tab) each step of a turn is
a span of its own: each node's run is `node <name>` (`node model`,
`node tools`), each model request `model <provider>/<model name>`
(`model openai/gpt-6-sol`), from the names the model gives LangChain, and
each tool call `tool <name>` (`tool transfer`). Each lasts from the step's
start to its end; a step that fails ends its span with the error (up to
1000 characters). The spans are side by side, not nested: LangChain's
callbacks open them, and nothing runs inside one, so what a tool does (a
call to another service, a commit) and LangGraph's commits of each step are
shown beside them. A span left open when the attempt ends (a tool that
suspends, a crash) has no end in that attempt; the next attempt opens a new
one when it runs the step again. The spans only show the turn: LangGraph
makes the same requests and commits with them.

### The request id

`ask(message, { requestId })` gives the message the id `requestId`; without
it, the invocation id (`ctx.request.id`), which is the same on every
attempt. That is what a retry needs: a handler runs again from its first
line after a crash, and its `ask` finds the message of the attempt before by
its id, instead of putting it in again.

- **In one attempt**, a second `ask` under an id the thread holds, the
  default included, in the same closure or another, gets the answer of that
  message's run, and its own message is not stored. To ask again in one
  invocation, pass another `requestId`.
- **Across attempts**, the same id is the retry: a run that ended returns
  its answer without a model request, and the run of the thread's last
  message, cut off, is resumed. `ask` tells a turn by its human message: a
  graph whose node adds a human message during the run is not resumed
  after a crash ([limits](limits.md#langgraph)).
- **Across invocations**, an id the thread holds returns the answer of that
  message's run, whichever invocation asked it: an id of your own (an order
  number, a client's message id) makes a message idempotent. The run of the
  thread's last message, if another invocation left it cut off, is resumed
  by an `ask` under its id, as LangGraph resumes a thread with pending steps.
  But once another message followed a run that never ended (cancelled, or
  left by an invocation never retried), `ask` under its id returns the last
  message before the next one, which is no answer: the message itself, or
  the error answer to its cut-off tool call ([limits](limits.md#langgraph)).

A message under an id of the caller's, given with the message:

<!-- from: packages/examples/docs/langgraph-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first run, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
  langgraph(ctx, ({ ask }) => ask(message, { requestId: id })),
```

Sent twice, it is answered twice with the same text, and the second
invocation makes no model request and no transfer:

```sh
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/books/main/moves    # one move of 4
```

Two turns in one invocation, the second under an id of its own:

<!-- from: packages/examples/docs/langgraph-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: (ctx, message: string) =>
  langgraph(ctx, async ({ ask }) => {
    const answer = await ask(message);
    const check = await ask('In one line: which accounts and amounts did you just move?', {
      requestId: `${ctx.request.id}:check`,
    });
    return { answer, check };
  }),
```

A crash in the second turn retries the invocation: the first `ask` returns
its stored answer, and the second resumes its run. The id must be the same
on every attempt, as these are: an id made at random in the handler is not
found by the retry, which then puts the message in again, after an error
answer to the cut-off run's open tool calls, so one message makes two turns,
and a tool the model calls runs in each.

Make the asks of a thread one after the other. `ask` does not queue: two
asks made at once (`Promise.all`) are two runs of the thread from the same
checkpoint, as two `invoke`s would be on any host. Each returns its answer,
but the thread keeps only the run that stored last: the other's message and
answer are not in its history.

## History in a view

<!-- from: packages/examples/docs/langgraph-teller.ts#history -->

```ts
history: (ctx) =>
  langgraph(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) => {
      if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
      // The tools' results are left out.
      if (!AIMessage.isInstance(m)) return [];
      const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
      // One that only calls tools often has no text: its calls are its rows.
      if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
      return rows;
    }),
  ),
```

`messages()` returns the thread's messages as LangGraph keeps them: the
human messages, the model's AI messages (one that only calls tools often
has no text) and a tool message for each call's result. This `history` returns the
user's and the assistant's messages with their text, and a `tool call` row
naming each tool the assistant called.

`withLangGraph` takes a view's context too. In a view the closure gets
`messages()`, `app` and a `config` with the thread only, and no `ask`;
`messages()` writes nothing and runs nothing. A view does not wait for a
running turn: it reads the thread as stored when it started
([views](../sessions/views.md#what-a-view-sees)).

## Tools

<!-- from: packages/examples/docs/langgraph-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );
```

- The run's callbacks keep the attempt alive while a model request is open
  or a tool runs. That covers a tool run by `ToolNode` or invoked from a node;
  a tool's function called directly, outside LangChain's runnables, is not
  kept alive.
- The stop signal reaches a tool as `config.signal` (the second argument's
  `signal`).
- The tool's idempotency key is the session's key and the tool call's id,
  never the invocation id. The call id is the one the stored AI message holds,
  so a run resumed by a retry or by another invocation (an `ask` under the same
  request id) runs the call under the same id, and providers give each call of
  a thread an id of its own (A-49). A key with `ctx.request.id` in it would
  differ in the invocation that resumes the run, and the callee would run
  twice.
- `ToolNode` runs no tool call whose id a tool message of the thread already
  answers. Providers give each call an id of its own; a model that repeats
  one, after the error answer of a cut-off call (below), has its call
  skipped.
- `ctx.suspendable` lets the invocation suspend on a wait in a tool made with
  LangChain's `tool`. In a tool whose own `_call` runs the function it pauses
  nothing, and the tool is kept alive for its whole length.
  [Tools](tools.md) has the details.

## When things go wrong

- **The attempt dies during a model request.** The retry resumes the run from
  its last stored step and makes the request again, with no limit in this
  package. A model reply that was stored is not requested again.
- **The attempt dies during a tool call.** The retry runs the tool call again
  under the same tool call id, unless its result was stored, so the
  idempotency key reaches the same callee invocation.
- **The provider refuses a model request.** A refusal that a retry would
  meet again ends the invocation with a `TerminalError` that says the model
  request was refused and with which status, such as "the model request was
  refused (401)": an error of the model request with an HTTP status of 4xx
  but 408, 409, 425 and 429, such as a bad request (400), a wrong key (401)
  or a model that does not exist (404), or LangChain's
  `ContextOverflowError`. Restate does not retry it. The provider's message,
  which can echo what the request carried, is not in it: it is on the model
  request's span in Restate's UI (cut to 1000 characters). Only a model
  request's error counts: a node's or a tool's own error stays retryable,
  whatever its status. The thread holds the message with no reply, and the
  next message's request holds both.
- **A model request fails otherwise.** A 5xx, a 408, 409, 425 or 429, or an
  error with no status (a network error, a timeout) is retryable: the
  attempt fails, Restate retries the invocation as its retry policy says, and
  the retry resumes the run. The provider's message is on the model
  request's span. LangGraph's own `GraphRecursionError`,
  `InvalidUpdateError` and `EmptyInputError` end the invocation with a
  `TerminalError` too. pi ends a turn on any model error after its own
  retries ([limits](limits.md)).
- **The invocation is cancelled.** The run rejects at once and the
  invocation ends with `CancelledError`; the spans of the model request or
  the tool call it stopped, and of its node, end as `aborted`. During a
  model request the step is not stored: the thread holds the message with no
  reply. During a tool the
  thread holds the model's reply with its tool call, unanswered (below). A
  tool that ignores `config.signal` runs on in the process after the
  invocation ended.
- **A turn left with open tool calls** (cancelled in a tool, or never
  retried): the next message goes in after one `ToolMessage` per open call,
  with status `error` and the content "This tool call was cancelled before it
  finished.", since a model provider rejects a request with an unanswered
  call. The answer says nothing of what the tool had done: a call it made
  may have completed.

[Turns](turns.md) compares these outcomes with pi.

## Options

| Option   | What it is                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------- |
| `app`    | `(ctx, checkpointer) => app`, called once per invocation on first use. Compile with `checkpointer`. |
| `thread` | The thread id. Default `'main'`.                                                                    |

## What the closure gets

Fresh for each invocation, and ended with the closure:

| Name         | What it is                                                                             |
| ------------ | -------------------------------------------------------------------------------------- |
| `ask`        | One turn of the thread, under `requestId` (default: the invocation id). Not in a view. |
| `messages()` | The thread's `messages` channel, `[]` for a new thread.                                |
| `app`        | The invocation's app, built on first use.                                              |
| `config`     | The thread, `durability: 'sync'`, the keep-alive `callbacks` and the stop `signal`.    |

A use after the closure ended throws a plain `Error`.

## Your own invoke

`app` and `config` are for a run `ask` does not make, such as one with its own
`recursionLimit`:

<!-- from: packages/examples/docs/langgraph-teller.ts#invoke -->

```ts
chatInSixSteps: (ctx, message: string) =>
  langgraph(ctx, async ({ app, config }) => {
    const state = await app.getState(config);
    const said: BaseMessage[] = state.values.messages ?? [];
    const found = said.some((m) => m.id === ctx.request.id);
    // A retry of a run that finished: its answer.
    if (found && state.tasks.length === 0) return said.at(-1)!.text;
    // A retry of a run cut off resumes it (null); a new message has the request id as its id.
    const input = found ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
    const result = await app.invoke(input, { ...config, recursionLimit: 6 });
    return result.messages.at(-1)!.text;
  }),
```

Pass `config` as given: `durability: 'sync'` stores each step before the
next, which is what a retry resumes from, and its callbacks keep the steps
alive and show them as spans. Give the message the request id, and on a
retry resume with `null`, or a second run of the message starts. This
example does not answer the tool calls a cut-off turn left open; your own
`invoke` has to put a `ToolMessage` for each ahead of the new message, as
`ask` does. A `GraphRecursionError` from the limit ends the invocation with
a `TerminalError`. For a Restate-aware run wired by hand, the package exports
the pieces (`SqlCheckpointSaver`, `KeepRunAlive`, `terminalOf`); the
[package README](../../packages/agents/README.md#langgraph) shows the wiring.

## Exactly

- [T-1 to T-9](../semantics.md#the-factory): the factory, a turn,
  `messages()`.
- [T-19 to T-26, T-37](../semantics.md#langgraph): the app, `ask`, retries,
  errors, open tool calls, the view.
- [T-40](../semantics.md#langgraph): the spans of a turn.
- [C-2, C-5, C-9, C-10](../semantics.md#4-cancellation-of-a-turn): LangGraph
  cancelled.
- [U-2, U-4, U-5](../semantics.md#5-suspension-in-a-turn): suspension in a
  LangGraph tool.
- [T-21, T-24, T-26, T-37](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
