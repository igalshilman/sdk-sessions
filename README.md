# Session objects on Restate

A _session object_ is a [Restate](https://restate.dev) virtual object in which every key (`alice`, `bob`, …) has its
own SQL database, `ctx.db`. The database is stored in Restate with the object's state, so there is no database server
to run. Handlers run one at a time per key, and only they write. Views read what has been committed, at any time, even
while a handler runs. Nothing is replayed after a failure: Restate runs the handler again from its first line, against
what the database committed, so a handler must be safe to run twice.

This repository has two libraries:

- **[`@restatedev/sessions`](packages/sessions/README.md)**: the Restate TypeScript SDK plus `restate.sessionObject`.
- **[`@restatedev/agents`](packages/agents/README.md)**: the pi agent framework on a session object. pi keeps its
  storage in the key's database, and a turn survives a crash and stops when it is cancelled.

Session objects run on Restate's explicit recovery protocol, so they need the Restate image
`ghcr.io/restatedev/restate:session-objects-protocol`, with the protocol's flag on
(`RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true`). The quick start below runs it.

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

## Quick start

You need Node 24 or later, pnpm (`corepack enable`), a Rust toolchain ([rustup](https://rustup.rs)) and Docker. Build
the native addon, then run the example above:

```sh
git clone https://github.com/restatedev/sdk-sessions.git && cd sdk-sessions
pnpm install
pnpm build                                      # the native addon, for this machine
node packages/examples/basic/notes.ts           # the service, on port 9080
```

In another terminal, start Restate:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  -e RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true \
  ghcr.io/restatedev/restate:session-objects-protocol
```

In a third, tell Restate where the service is (Restate runs in Docker, so it reaches the service at
`host.docker.internal`), then call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/list           # ["Buy milk"]
```

Restate's UI, at <http://localhost:9070>, shows each invocation and its attempts. To use the packages in a project of
your own, follow [getting started](docs/getting-started.md).

## pi on a session object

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

## Documentation

- [`docs/README.md`](docs/README.md): the map of the documentation, by question.
- [Getting started](docs/getting-started.md), then [concepts](docs/concepts.md): the model in one page.
- [The tutorial](packages/template/README.md): a wallet built one idea per file, from a virtual object to an assistant
  on pi.
- Session objects: [the database](docs/sessions/database.md), [retries](docs/sessions/retries.md),
  [calls and sends](docs/sessions/calls-and-sends.md), [long work](docs/sessions/long-work.md),
  [cancellation](docs/sessions/cancellation.md), [views](docs/sessions/views.md),
  [operations](docs/sessions/operations.md), [testing](docs/sessions/testing.md).
- pi: [overview](docs/agents/README.md), [`withPi`](docs/agents/pi.md), [turns](docs/agents/turns.md),
  [tools](docs/agents/tools.md), [limits](docs/agents/limits.md).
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
