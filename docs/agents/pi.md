# pi

This page shows how to run a pi-durable agent on a session object with `withPi`: its turns, each under a request
id, its history, and its tools. It also says what a crash, a retry and a
cancellation do to a pi turn. The code on this page is one file you can run,
[`packages/examples/docs/pi-teller.ts`](../../packages/examples/docs/pi-teller.ts);
its top comment has the commands. Once it runs and is registered:

```sh
curl localhost:8080/pi_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/pi_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/pi_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

In your project, install `@restatedev/agents` with `@restatedev/sessions` and pi's packages:

```sh
npm install @restatedev/agents @restatedev/sessions @earendil-works/pi-durable@~1.8.0 @earendil-works/pi-ai@~1.8.0 @earendil-works/chord@~1.8.0
```

The tool below builds its parameters with `@earendil-works/pi-schema`;
install it too if you import it, at the same version:
`npm install @earendil-works/pi-schema@~1.8.0`.

Restate runs from its image, and the service is registered as in getting started
([run it](../getting-started.md#run-it)).

## The model's key

pi's providers read their key from the environment of the process that
serves the session object, not from Restate: `openaiProvider()` reads
`OPENAI_API_KEY`, and each other provider of `@earendil-works/pi-ai` its own
variable (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …). Set it where you start the
service:

```sh
OPENAI_API_KEY=… node docs/pi-teller.ts    # from packages/examples
```

A wrong key fails the turn: the caller gets a `TerminalError` whose message
is pi's reason (`unanswered: model_error`); the provider's error is on the
turn's span in Restate's UI
([when things go wrong](#when-things-go-wrong)).

## Configure once

`withPi(options)` runs once, at module scope. It returns `pi(ctx, closure)`,
which you call in a handler.

<!-- from: packages/examples/docs/pi-teller.ts#factory -->

```ts
const models = createModels();
models.setProvider(openaiProvider());

const agent = { model: { provider: 'openai', modelId: 'gpt-6-sol' } };
const pi = withPi({ models, agent, tools: (ctx) => [transfer(ctx)] });
```

## A turn

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
```

`ask(message)` submits the message to pi's root conversation and returns
the text of the reply that answered it. A run that does not end `done`
rejects `ask` with a `TerminalError` whose message is
`unanswered: <pi's reason>`, `unanswered: model_error` say. The detail pi
stored, such as the provider's error message, can echo what the request
carried, so it does not go to the caller: it is on a span `withPi.ask` of
the invocation, in Restate's UI, which ends with the error
`unanswered: <reason>: <detail>` (the detail up to 1000 characters). A turn
that is answered opens no span `withPi.ask`.

In Restate's UI (the invocation's page, Waterfall tab) each step of a turn is
a span of its own: each model request is `model <provider>/<model id>`
(`model openai/gpt-6-sol`), from the request until its response ends, and
each tool call is `tool <name>` (`tool transfer`), around the tool's
`execute`, with what the tool does (a call to another service, a commit)
nested under it. Two tool calls at work at once are two spans side by side.
A step that fails ends its span with the error: the tool's, or the
provider's (up to 1000 characters); a stream that is aborted, or no longer
read, before its response ends closes its span as `aborted` or `abandoned`.
pi's own commits, which store each step,
are shown beside the spans, not under them. A span left open when the
attempt ends (a tool that suspends, a crash) has no end in that attempt, and
the UI shows it "closed at attempt end"; the next attempt opens a new one
when it runs the step again. The spans only
show the turn: pi makes the same requests and commits with them.

### The request id

pi names each submission with a request id, and returns the submission it
already holds under an id instead of making a new one. That is what a retry
needs: a handler runs again from its first line after a crash, and its `ask`
finds the submission of the attempt before by its id, instead of asking the
model again. `ask(message, { requestId })` submits under `requestId`, given
to pi as it is; without it, under the invocation id (`ctx.request.id`),
which is the same on every attempt. pi refuses an id that is empty or holds
a lone surrogate or NUL: that `ask` rejects with pi's `StorageRequestError`.

- **In one attempt**, one id is one submission. A second `ask` under the
  same id, the default included, in the same closure or another, gets the
  first's answer (or the first's error), and its message is not stored. To
  ask again in one invocation, pass another `requestId`.
- **Across attempts**, the same id is the retry: a submission already
  answered returns its answer without a model request, one in flight
  continues, and one not yet made is made.
- **Across invocations**, an id the conversation holds returns that
  submission's answer, whichever invocation made it: an id of your own (an
  order number, a client's message id) makes a message idempotent. If the
  invocation that made it ended while its run was in flight, that run was
  aborted (below), and `ask` under its id rejects with `unanswered: aborted`.

A message under an id of the caller's, given with the message:

<!-- from: packages/examples/docs/pi-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first submission, once that was answered, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
  pi(ctx, ({ ask }) => ask(message, { requestId: id })),
```

Sent twice, it is answered twice with the same text, and the second
invocation makes no model request and no transfer:

```sh
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/books/main/moves    # one move of 4
```

Two turns in one invocation, the second under an id of its own:

<!-- from: packages/examples/docs/pi-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: (ctx, message: string) =>
  pi(ctx, async ({ ask }) => {
    const answer = await ask(message);
    const check = await ask('In one line: which accounts and amounts did you just move?', {
      requestId: `${ctx.request.id}:check`,
    });
    return { answer, check };
  }),
```

A crash in the second turn retries the invocation: the first `ask` returns
its stored answer, and the second continues its run. The id must be the same
on every attempt, as these are: an id made at random in the handler is not
found by the retry, which then keeps the earlier run and submits the message
again, so one message makes two turns, and a tool the model calls runs in
each.

pi runs one turn of a conversation at a time. Two `ask`s made at once in one
closure (`Promise.all`) are answered one after the other; with pi's
`settings.followUpMode: 'all'`, the asks queued while a turn runs share the
next turn and its answer. When the first of asks made at once fails, pi keeps
the second queued (its default `settings.afterFailedRun: 'keep'`) and starts
nothing: the second `ask` never settles, also in a retry. Under
`Promise.all` the invocation fails with the first's error; with
`Promise.allSettled` it waits, shut down and run again at each inactivity
timeout, with the key's later invocations behind it, until it is cancelled
or killed; the next invocation then aborts the queued message.
Make the asks one after the other when one may fail (or set
`afterFailedRun: 'withdraw'`, and the second rejects with
`unanswered: run_failed`).

Use one closure at a time on a key: await each `pi(ctx, …)` before the next.
Two closures at once open a Harness each over the same storage, which pi
does not support: when both open before either writes, pi refuses the second
one's commit with a plain `Error` (`ID … already belongs to …`), which
Restate retries; a closure opened while the other's turn runs may run that
turn's model request or tool call a second time, or abort it. Closures one
after the other are fine, with one corner on a retry: a closure that stays
open after its `ask` runs a later closure's cut-off turn in its own Harness,
with its own registry, so give every closure the same tools (the `tools`
option).

## History

<!-- from: packages/examples/docs/pi-teller.ts#history -->

```ts
history: (ctx) =>
  pi(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) => {
      if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
      // pi's system prompt and the tools' results are left out.
      if (m.role !== 'assistant') return [];
      return m.content.flatMap((c) => {
        if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
        return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
      });
    }),
  ),
```

`messages()` returns the root conversation's messages as pi keeps them, `[]`
before its first turn: pi's system prompt, the tools' results, and an
assistant message with no text for each round that only called tools. This
`history` returns the user's and the assistant's messages with their text,
and a `tool call` row naming each tool the assistant called. It runs no
model request and resumes no run.

It is read in a handler, not a view: pi's storage creates its tables as it
opens, so on a key never written `messages()` writes them, and a view's
database refuses writes. A handler runs after the key's turn that runs or is
suspended, so `history` waits until that turn has ended. To show a turn
while it runs, record what you need in a table of your own from the handler
and read it in a view, as the Stop example of [turns](turns.md#what-a-turn-is)
does.

## The agent of a conversation

The `agent` option (the model, the instructions, …) is what a key's
conversation is created with, by its first `ask`. pi keeps a conversation's
agent: deploying the factory with another model or other instructions
changes nothing for keys that have chatted. To change the agent of a
conversation that exists, call pi's `configure` on the root through the
closure's `harness()`:

<!-- from: packages/examples/docs/pi-teller.ts#reconfigure -->

```ts
// The `agent` option is what a key's conversation is created with; pi's `configure` changes one that exists.
reconfigure: (ctx, modelId: string) =>
  pi(ctx, async ({ harness }) => {
    // On a key that has not chatted, this creates the conversation with the factory's agent first.
    const root = await (await harness()).root(BACKGROUND_CONTEXT, { agent });
    await root.configure({ model: { provider: 'openai', modelId } }, BACKGROUND_CONTEXT);
  }),
```

`configure` replaces the fields it is given and leaves the others; `null`
clears one. The next turn uses the new agent.

## Tools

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

- `tools(ctx)` is called once per invocation, before the closure runs, also
  when the closure only reads. Its tools are installed as one pi extension
  named `withPi.tools`. An agent that selects extensions by name must name
  `withPi.tools`, or these tools are left out.
- A tool decided per call goes into the closure's `registry`, before the
  first `ask` or `harness()`.
- Each tool call runs in `ctx.stoppable`: the attempt is kept alive while it
  runs, and the stop signal reaches the tool as its context's `abortSignal`
  (the third argument of `execute`).
- `ctx.suspendable` around a wait on another service lets the invocation
  suspend on it. [Tools](tools.md) has the details.

## When things go wrong

- **The attempt dies during a model request.** pi counts the cut-off request
  as a failure under its retry policy (`settings.retry`: 3 retries from
  a 2 s base delay by default), waits, and requests again. Cut-offs and model
  errors share that one count: the fourth failure of either kind ends the
  run unanswered, and `ask` rejects with a `TerminalError`
  (`unanswered: interrupted` after four cut-offs), which Restate does not
  retry. That turn is never answered. A model reply pi stored is not
  requested again.
- **The attempt dies during a tool call.** A tool declared `replay: 'safe'`
  runs again under the same call id, so its idempotency key reaches the same
  callee invocation. Any other tool's call is answered with an error result
  ("interrupted and may have partially run"), and the run goes on with it.
- **A model request fails.** pi retries it inside the attempt if pi deems the
  error retryable, under the same retry policy. When the policy gives up, or
  the error is not retryable, `ask` rejects with a `TerminalError`, which
  Restate does not retry. Its message is pi's reason
  (`unanswered: model_error`): the caller gets it, and Restate shows it as
  the invocation's failure. The provider's error is on the span
  `withPi.ask`.
- **The invocation is cancelled.** A model request in flight is aborted at
  once, and the history holds the message with no reply. A tool gets the
  aborted signal; pi waits for its `execute` to settle, then ends the turn.
  A tool that ignores the signal runs to its end first. The invocation ends
  with `CancelledError`. The next message's first model request holds the
  cancelled message before the new one.
- **A run left by another invocation** (cancelled while suspended, or never
  retried) is aborted at the next writing open, not resumed; its message
  stays in the history with no reply. A run of an earlier attempt of the
  same invocation is resumed, whatever its request id: the integration
  records, in pi's own commits, which invocation last wrote pi's storage.

[Turns](turns.md) says what the caller gets and what the history holds in each case.

## Options

| Option                            | What it is                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `models`, `settings` and the rest | pi's `Harness.open` options, without `registry` and `readOnly`. `settings.restartLimit` is `Infinity` unless you give one. |
| `tools`                           | `(ctx) => tools`, called once per invocation and installed as the extension `withPi.tools`.                                |
| `agent`                           | The agent a key's conversation is created with, at its first `ask`; a conversation that exists keeps its own.              |
| `context`                         | The chord context of pi's calls. Default `BACKGROUND_CONTEXT`.                                                             |

`settings.retry` goes to pi unchanged: a higher `maxRetries` lets a turn
survive more cut-offs, and retries model errors more often too.

## What the closure gets

Fresh for each invocation, and ended with the closure:

| Name         | What it is                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------ |
| `registry`   | pi's registry, with the `tools` option's tools in it. Install more before the first `ask`. |
| `ask`        | One turn of the root conversation, under `requestId` (default: the invocation id).         |
| `messages()` | The root conversation's messages.                                                          |
| `harness()`  | pi's own Harness, opened for writing. `ask` uses the same one.                             |

Nothing is opened until the closure uses it, and what it opened is closed
when the closure ends. A call after that rejects with a plain `Error`.

## pi's own Harness

`harness()` is for what pi offers beyond one turn of the root conversation.
It is opened on `ctx.db` with every model request and every tool call kept
alive and stopped by a cancellation, `restartLimit: Infinity` unless your
`settings` give one, and any run another invocation left aborted. For a
Harness you open yourself, the package exports the pieces (`openSqlKvStorage`, `SqlKvDatabase`, `keptModels`,
`keptTools`, `abortLeft`); the
[package README](../../packages/agents/README.md#pi) lists them. A Harness
on another database than `ctx.db` (a database of the key's own for pi's
tables) gives `abortLeft` that database as its fourth argument.

## Exactly

- [T-1 to T-9](../semantics.md#the-factory): the
  factory, a turn, `messages()`.
- [T-10 to T-18](../semantics.md#pi): pi's turn, retries, tools, `abortLeft`.
- [C-1, C-4, C-9, C-10](../semantics.md#4-cancellation-of-a-turn): pi
  cancelled.
- [U-1, U-3, U-8](../semantics.md#5-suspension-in-a-turn): suspension in a pi
  tool.
- [T-13 and the others](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
