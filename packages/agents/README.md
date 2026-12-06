# @restatedev/agents

pi on [`@restatedev/sessions`](../sessions/README.md). The integration is
pi-durable's own storage moved into a session object's database (`ctx.db`),
plus the little a turn needs to survive a crash in a handler and to stop when
it is cancelled. You write a plain `restate.sessionObject`, open pi over
`ctx.db` with the integration, and use pi as its own docs describe. pi keeps
its own history.

The guide to the integration, page by page, starts at [`docs/README.md`](../../docs/README.md).

The entry is `@restatedev/agents/pi`. pi's packages are peer dependencies:
install `@earendil-works/pi-durable` `~1.8.0`, `@earendil-works/pi-ai`
`~1.8.0` and `@earendil-works/chord` `~1.8.0` beside `@restatedev/sessions`,
so that your code and the integration share them.

pi's providers read the model's key from the environment of the process that
serves the session object, not from Restate: `openaiProvider()` reads
`OPENAI_API_KEY`, and each other provider of `@earendil-works/pi-ai` its own
variable ([the model's key](../../docs/agents/pi.md#the-models-key)).

A handler is not replayed: a retried attempt runs from its first line,
against what the database holds. What the integration settles:

- **The attempt is kept alive while a model answers or a tool runs.** Each
  model request and each tool call, a call of Restate's (`ctx.rpc`) the tool
  makes included, runs in `ctx.stoppable`, with nothing written in the tool;
  otherwise Restate shuts the attempt down after a minute without activity,
  and the request is made again, or the tool's work done again. A tool is
  kept alive for its whole length unless it awaits in `ctx.suspendable`: a
  tool that only waits on another service writes
  `await ctx.suspendable(() => ctx.rpc(...).handler(...))`, and while that
  call is pending its scope keeps nothing alive, so an invocation with
  nothing else at work may suspend on the call.
- **A retried attempt finds the turn it was in**, by the turn's request id
  (by default `ctx.request.id`), instead of asking for it again. A tool that
  calls another object passes an idempotency key made of the request's id
  and the tool call's id.
- **A cancelled turn stops.** A cancellation (a Stop button: a view that
  calls `ctx.cancel`, see
  [cancelling an invocation](../sessions/README.md#cancelling-an-invocation))
  aborts the model request or the tool in flight at once, through the
  scope's stop signal, and the framework stops its run. What it stores as it
  stops is stored, and the turn ends as cancelled (`[409] Cancelled`)
  promptly. A cancellation during a tool's call to another object cancels
  that call's invocation and ends the turn the same way; no model request is
  answered after it. The next message takes one model request, which holds
  the cancelled message. A tool that ignores the signal runs to its end: pi
  waits for it, then ends the turn as cancelled.
- **An attempt that ends mid-request stops too:** its request is aborted,
  and the retried attempt asks again. pi counts each such cut-off with the
  model's errors against its retry policy: a request cut off four times ends
  the turn unanswered.

So a tool's call to another object does not suspend the invocation, unless
the tool awaits it in `ctx.suspendable`. A call outside a
tool, `ctx.working` and `ctx.stoppable`, or in `ctx.suspendable`, that
outlives Restate's inactivity timeout (a minute) suspends the invocation,
holding no process; a cancellation then ends the turn but not that call (a
[known limit](../sessions/README.md#known-limits)).

What a turn does, rule by rule, what the tests show of it and what it
assumes of Restate, pi and you is specified in
[`docs/semantics.md`](../../docs/semantics.md).

## pi

Example: [`basic/pi.ts`](../examples/basic/pi.ts).

`withPi(options)` is configured once, at module scope, and runs each
invocation's closure:

```ts
const pi = withPi({ models, agent: { model }, tools: (ctx) => [transfer(ctx)] });

chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
history: (ctx) => pi(ctx, ({ messages }) => messages()),
```

`options` are pi's `Harness.open` options without `registry` and `readOnly`,
`tools`, the root conversation's `agent`, and a chord `context` (default
`BACKGROUND_CONTEXT`). `tools(ctx)` is called once per invocation, with its
`ctx`, and its tools are installed in the invocation's registry as one
extension, `withPi.tools`. A tool decided per call can also be installed in
the closure, in its `registry`. `agent` (the model, the instructions, …) is
what a key's conversation is created with, by its first `ask`; a
conversation that exists keeps its own, and pi's `configure` on the root,
through `harness()`, changes it
([the agent of a conversation](../../docs/agents/pi.md#the-agent-of-a-conversation)).
The closure gets, fresh for each invocation:

- `registry`: pi's registry, the option's tools in it; install more before the first `ask` or `harness()`.
- `ask(message, { requestId })`: a turn of the root conversation, submitted to pi under `requestId` (default: the
  invocation id); returns the answer's text.
- `messages()`: the root conversation's messages, `[]` before its first turn; resumes nothing.
- `harness()`: pi's Harness, opened for writing; `ask` uses the same one.

Exported types: `PiOptions`, `Pi`, `AskOptions`.

From the first `ask` or `harness()`, pi may run a tool call a crash cut off.
`ask` submits the message under its request id, so a retry waits for the
same run. One id is one submission, as pi keeps them: in one attempt, a
second `ask` under an id the conversation holds (the default id twice, in
one closure or in closures of any factories, or one explicit id twice) gets
the first's answer, or the first's `unanswered: …` error, and stores
nothing, so a second turn in one invocation passes another `requestId`;
across attempts the same id is the retry; across
invocations an id the conversation holds returns that submission's answer,
which makes a message under an id of the caller's own idempotent. The id
must be the same on every attempt: one made at random makes a retry a
second turn of the message. Ask one after the other, from one closure at a
time: pi queues asks made at once, and when the first fails it keeps the
second queued, which then never settles; two closures at once open two
Harnesses on one storage, which pi does not support
([pi](../../docs/agents/pi.md#the-request-id)). A run that
does not end `done` is a `TerminalError` whose message names pi's reason
only (`unanswered: model_error`); the provider's message, which can echo what
the request carried, is on the span `withPi.ask` in Restate's UI, which ends
with `unanswered: <reason>: <detail>`. A tool that throws, a `TerminalError`
included, does not end the turn: pi answers the call with an error result
the model sees, and the run goes on. A background compaction pi started that
is still running when the closure ends is aborted, and the next turn runs it
again ([limits](../../docs/agents/limits.md)). Two turns in one invocation
([`pi-teller.ts`](../examples/docs/pi-teller.ts)):

```ts
confirm: (ctx, message: string) =>
  pi(ctx, async ({ ask }) => {
    const answer = await ask(message);
    const check = await ask('In one line: which accounts and amounts did you just move?', {
      requestId: `${ctx.request.id}:check`,
    });
    return { answer, check };
  }),
```

`messages()` reads through a read-only Harness, which runs nothing, unless this invocation has opened pi for
writing; on a key never written it commits pi's storage migrations, and after a closure of the same attempt that
opened pi for writing and wrote nothing, the writer row. `harness()` keeps model requests and tool calls alive
and stops them on a cancellation (`keptModels`, `keptTools`), sets
`restartLimit: Infinity` unless your `settings` give one (pi parks work after
5 crashes otherwise), and aborts a run another invocation left (`abortLeft`).

Nothing is opened until the closure uses it, and what was opened is closed
when the closure ends. History is read in a handler, not a view: pi-durable's
storage migrates its tables as it opens, and a view's database refuses writes.

The pieces, for a need the factory does not cover: `openSqlKvStorage`,
`SqlKvDatabase`, `keptModels`, `keptTools`, `abortLeft`.

- `openSqlKvStorage(ctx.db)`: pi-durable's storage, each pi commit one
  transaction of the session (`SqlKvDatabase`, chord's SQLite facade over it).
- `keptModels(ctx, models)`: the model registry, each request kept alive.
- `registry: keptTools(ctx, registry)` as the Harness opens: every tool of
  the registry kept alive.
- From pi itself: submit with a `requestId` that is the same on every attempt (`ctx.request.id`); declare tools
  `replay: 'safe'`, so a tool a crash cut off runs again with the same call
  id.
- A tool that awaits its call in `ctx.suspendable` lets the invocation
  suspend on it: the tool's `execute` runs inside its scope, which stops
  counting while the call is pending. When the call answers, the next
  attempt resumes the run and runs the tool again with the same call id, and
  its idempotency key reaches the same invocation; the model is not asked
  again for the reply that called the tool. What the tool did before the
  `ctx.suspendable` is done again.
- A crash in a tool resumes the turn without asking the model again.
- **Stopping a turn:** `keptModels` gives each request the stop signal
  beside pi's own, and `keptTools` gives it to each tool as its chord
  context's `abortSignal`; pi commits an aborted request as the run's
  failure, and the submission ends unanswered, as cancelled.
  `abortLeft(ctx, harness, context)` before the turn: a run another
  invocation left (cancelled while nothing could stop it, crashed as it
  stopped) is aborted, not resumed; this invocation's own is, whatever its
  request id. The history holds the cancelled message with no reply.
  `abortLeft` tells them apart by the table `restate_withpi_writer`, which
  pi's next writing commit after it fills with the invocation id.
  `abortLeft(ctx, harness, context, db)` reads and records it on `db`, by
  default `ctx.db`: give it the database you gave `openSqlKvStorage` (the
  same object, not a wrapper of it).

## Tables

The integration's tables are `restate_pi_*` (pi's) and `restate_withpi_writer` (which invocation last wrote pi's
storage) in `ctx.db`. Give yours other names: a table of yours named `restate_withpi_writer` with another shape fails every turn.

## Tests

`pnpm --filter @restatedev/agents test`: on scripted models (`test/fakes/`), a
turn whose attempt dies in a tool call and is finished by the next attempt,
turns stopped during a model request and a tool's call (`test/stop.test.ts`),
a long tool kept alive and stopped (`test/tools.test.ts`), and a tool
awaiting its call in `ctx.suspendable` (`test/suspendable.test.ts`);
pi-durable's storage suite; and a check that the entry reaches only pi's
packages. `test/slow.ts` is a session object whose model takes
`SLOW_SECONDS` (default 75) to answer, with a tool whose call takes
`SLOW_TOOL_SECONDS` (in `ctx.suspendable` with `SLOW_TOOL_SUSPENDS=1`) or
that works `SLOW_WORK_SECONDS`, for a real server (give `PORT`;
`NO_KEEPALIVE=1` turns the keep-alive off).
