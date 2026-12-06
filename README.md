# Session objects on Restate

A _session object_ is a kind of [Restate](https://restate.dev) service of its own, in which every key (`alice`, `bob`,
…) has its own SQL database, `ctx.db`. The database is stored in Restate with the object's state, so there is no
database server to run. Handlers run one at a time per key, and only they write. Views read what has been committed, at
any time, even while a handler runs. Nothing is replayed after a failure: Restate runs the handler again from its first
line, against what the database committed, so a handler must be safe to run twice.

This repository has two libraries:

- **[`@restatedev/sessions`](packages/sessions/README.md)**: the Restate TypeScript SDK plus `restate.sessionObject`.
- **[`@restatedev/agents`](packages/agents/README.md)**: agent frameworks on a session object, pi and LangGraph. The
  framework keeps its storage in the key's database, and a turn survives a crash and stops when it is cancelled.

Session objects run on Restate's explicit recovery protocol, so they need the Restate image
`ghcr.io/restatedev/restate:session-objects-protocol`, with the protocol's flag on
(`RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true`). [Getting started](#getting-started) runs it.

## A session object

This one keeps notes per user ([`basic/notes.ts`](packages/examples/basic/notes.ts)):

```ts
import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  // Creates each key's database. Each statement runs once per key; append new ones later as needed.
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, note: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [note]);
    },
  },
  views: {
    /** A view only reads, so it can run while `add` is writing. */
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map(({ text }) => text);
    },
  },
});

await restate.serve(notes);
```

## Getting started

You need Node 24 or later and Docker. Copy [the tutorial](packages/template/README.md), a project of its own, install
it, and start its first lesson, a wallet with one handler (Node 24 runs TypeScript files as they are).
`@restatedev/sessions` comes with its native addon built for Linux (x64 and arm64) and for macOS on arm64
([getting started](docs/getting-started.md#make-a-project) says what to do on another machine).

```sh
npx degit restatedev/sdk-sessions/packages/template wallet
cd wallet
npm install
node src/01_object.ts                           # the lesson, on port 9080
```

In another terminal, start Restate from its image:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  -e RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true \
  ghcr.io/restatedev/restate:session-objects-protocol
```

In a third, tell Restate where the lesson is (Restate runs in Docker, so it reaches the lesson at
`host.docker.internal`), then call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/wallet/alice/hello         # "Hello, alice!"
```

The template is a tutorial: each lesson in its `src/` adds one idea to the wallet, and
[its README](packages/template/README.md) says how to move on to the next. To start a project of your own instead,
[getting started](docs/getting-started.md) installs `@restatedev/sessions` into an empty directory, and says more about
each step and what happens when something goes wrong. To run the repository's own examples from a checkout, see
[the examples](packages/examples/README.md#run-an-example) and [`CONTRIBUTING.md`](CONTRIBUTING.md).

## In Restate's UI

Restate's UI, at <http://localhost:9070>, shows each invocation with its attempts, and in each attempt the handler's
spans (`ctx.span`), commits, calls and sends. Here, a handler of an `orders` object records an order, reserves stock
with a call to another session object, charges a card in `ctx.working`, books a courier with a call to a service that
waits on a durable timer, and commits the payment with a send that ships the order later:

![The waterfall of an invocation of orders/place with one attempt: spans record, reserve, charge, courier and confirm on a time line, with the calls to stock/reserve and courier/book and the commits](docs/images/ui-steps-waterfall.png)

When an attempt fails, Restate runs the handler again from its first line, against what the database committed. In
this invocation of the same handler, the payment provider fails the first attempt after the order's commit; the process
is killed during the second attempt's charge. The retries find the order recorded, and their call to reserve reaches the
first one (the call has an idempotency key) and gets its result; the third attempt returns:

![The Attempts tab of an invocation of orders/place: attempt 1 failed with "payment provider unavailable" after committing the order, attempt 2 failed when its process was killed during charge, and attempt 3 ran every span, committed and sent orders/ship, and returned](docs/images/ui-retries-attempts.png)

The same invocation as a waterfall, with the backoff between the attempts:

![The waterfall of the same invocation: three attempts, two failed in red and the last in green, with their spans, calls and commits and the backoffs between them](docs/images/ui-retries-waterfall.png)

## pi on a session object

Install `@restatedev/agents` with `@restatedev/sessions` and pi's packages ([`withPi`](docs/agents/pi.md#install)):

```sh
npm install @restatedev/agents @restatedev/sessions @earendil-works/pi-durable@~1.7.0 @earendil-works/pi-ai@~1.7.0 @earendil-works/chord@~1.7.0
```

`withPi` of `@restatedev/agents/pi` is configured once, with pi's models, the agent and its tools; a handler of yours
then runs a pi turn per invocation ([`basic/pi.ts`](packages/examples/basic/pi.ts)):

```ts
const pi = withPi({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: (ctx) => [transfer(ctx)],
});

chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
```

## LangGraph on a session object

`withLangGraph` of `@restatedev/agents/langgraph` is in this repository's `main`, and comes to npm with the next
release; until then, [install](docs/agents/langgraph.md#install) packs it from a checkout. It is configured once, with
the app it builds for each invocation on the checkpointer it is given; a handler of yours then runs a turn of the
thread per invocation, and a view reads it ([`basic/langgraph.ts`](packages/examples/basic/langgraph.ts)):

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

chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
history: (ctx) =>
  langgraph(ctx, async ({ messages }) => (await messages()).map((m) => ({ role: m.getType(), text: m.text }))),
```

## Documentation

- [`docs/README.md`](docs/README.md): the map of the documentation, by question.
- [Getting started](docs/getting-started.md), then [concepts](docs/concepts.md): the model in one page.
- [The tutorial](packages/template/README.md): a wallet built one idea per file, from a session object with one handler
  to an assistant on pi.
- Session objects: [the database](docs/sessions/database.md), [retries](docs/sessions/retries.md),
  [calls and sends](docs/sessions/calls-and-sends.md), [long work](docs/sessions/long-work.md),
  [cancellation](docs/sessions/cancellation.md), [views](docs/sessions/views.md),
  [operations](docs/sessions/operations.md), [testing](docs/sessions/testing.md).
- Agents: [overview](docs/agents/README.md), [`withPi`](docs/agents/pi.md),
  [`withLangGraph`](docs/agents/langgraph.md), [turns](docs/agents/turns.md), [tools](docs/agents/tools.md),
  [limits](docs/agents/limits.md).
- [The specification](docs/semantics.md): every rule of handlers, views and turns, with the tests that show it.
- The package references: [`@restatedev/sessions`](packages/sessions/README.md), its
  [storage addon](packages/sessions/native/README.md), [`@restatedev/agents`](packages/agents/README.md); and
  [the examples](packages/examples/README.md).

## Repository

A pnpm workspace of five packages, each with its own README, and the addon's package per platform
(`packages/sessions/npm`):

- [`packages/sessions`](packages/sessions/README.md): `@restatedev/sessions`, with the Rust addon in
  [`native/`](packages/sessions/native/README.md).
- [`packages/agents`](packages/agents/README.md): `@restatedev/agents`.
- [`packages/template`](packages/template/README.md): the tutorial.
- [`packages/examples`](packages/examples/README.md): examples, each a file you run with Node.
- [`packages/e2e`](packages/e2e/README.md): tests against a real Restate server, and of the packages as a user installs
  them.

[`CONTRIBUTING.md`](CONTRIBUTING.md) says how to build and test the repository (`pnpm test` runs every unit test, with
no Restate server), run the tests against a real Restate server, package and release it.
