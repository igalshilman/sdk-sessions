# Testing sessions and turns

Because explicit recovery handlers execute from line 1 on every attempt, the highest-value tests prove **what happens when an attempt fails, crashes, cancels, or suspends halfway through**. You can test almost all of that in milliseconds without Docker or live LLM API keys, then reserve a small suite of end-to-end tests against a real Restate server for protocol behavior.

## Choosing the right test layer

| What you want to prove                                                                                        | Test layer                                                | Speed & dependencies                                     |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| SQL schema migrations, transactions, rollbacks, receipt deduplication, views                                  | **In-process attempt harness** (`invoke` + `Map` store)   | ~5 ms per test; real native SQLite addon, zero Docker    |
| Agent turn recovery, tool call ID preservation, cancellation cleanup, model error classification              | **In-process harness + scripted model**                   | ~20–100 ms per test; zero LLM API keys or network        |
| Heartbeats, real suspension, server-driven cancellation, `ctx.invocation.storage` & signals, SIGTERM `goAway` | **E2E against protocol-enabled Restate Docker container** | Seconds per test; full HTTP/2 explicit recovery protocol |

## Layer 1: Testing attempts in-process without Restate

`@restatedev/sessions/internal` exports `invoke`, `Stop`, `AttemptHost`, and `Store` so you can run your real session object handlers and views against the real native SQLite engine over a plain in-memory `Map<string, Uint8Array>`!

Here is a complete test helper that simulates two attempts of the same invocation (Attempt 1 crashes mid-flight; Attempt 2 retries against the **same** committed `Map` and **same** invocation ID):

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import * as restate from '@restatedev/sessions';
import { invoke, Stop, type AttemptHost, type Store } from '@restatedev/sessions/internal';

function memoryStore(map = new Map<string, Uint8Array>()): Store {
  return {
    async get(key) {
      return map.get(key);
    },
    set(key, value) {
      map.set(key, new Uint8Array(value));
    },
    clear(key) {
      map.delete(key);
    },
    async sync() {},
    async keys() {
      return [...map.keys()];
    },
  };
}

function makeHost(
  state: Map<string, Uint8Array>,
  options: { key: string; id: string; attempt?: number; sent?: unknown[] },
): AttemptHost {
  const stop = new Stop();
  const sent = options.sent ?? [];
  return {
    key: options.key,
    namespace: `test/${options.key}`,
    store: memoryStore(state),
    stop,
    request: {
      id: options.id,
      attempt: options.attempt ?? 1,
      headers: new Map(),
      body: new Uint8Array(),
      extraArgs: [],
      attemptCompletedSignal: new AbortController().signal,
      attemptHeaders: new Map(),
    },
    async call(target) {
      throw new Error(`Unexpected RPC in test: ${target.service}/${target.handler}`);
    },
    send(target) {
      sent.push(target);
    },
    cancel() {},
  };
}
```

Now you can test **retry idempotency**, **transaction rollback**, **transactional `tx.send`**, and **concurrent view snapshots** deterministically:

```ts
test('retry after committed receipt does not double-credit or double-send', async () => {
  const state = new Map<string, Uint8Array>();
  const sent: unknown[] = [];

  // Attempt 1 commits SQL + tx.send
  const host1 = makeHost(state, { key: 'alice', id: 'inv-1', attempt: 1, sent });
  const bal1 = await invoke(wallet, 'credit', host1, { id: 'grant-42', amount: 100 });
  assert.equal(bal1, 100);
  assert.equal(sent.length, 1);

  // Attempt 2 retries with the SAME state and SAME invocation ID (simulating crash before response)
  const host2 = makeHost(state, { key: 'alice', id: 'inv-1', attempt: 2, sent });
  const bal2 = await invoke(wallet, 'credit', host2, { id: 'grant-42', amount: 100 });
  assert.equal(bal2, 100);
  assert.equal(sent.length, 1); // Receipt prevented a duplicate commit and send!
});
```

### What the in-process harness does — and does not — simulate

- **Does run for real:** Embedded Turso SQLite engine, schema migrations, transactions, rollbacks, `tx.send` commit hook (`withCommit`), `Stop` scopes (`working` / `stoppable` / `suspendable`), simulated cancellation (`host.stop.cancel()`), simulated attempt end (`host.stop.end(err)`), and view snapshots (clone `new Map(state)` to freeze a view's snapshot while a writer advances `state`!).
- **Does NOT simulate (no VM):** Heartbeats, inactivity timeouts, real suspension, and `ctx.invocation.storage` / `ctx.invocation.signal` (which throw `TerminalError` without a VM; `ctx.span` runs as a passthrough).

## Layer 2: Testing agent recovery with scripted models

Never rely on live LLM calls in CI to verify crash recovery — they are slow, expensive, flaky, and impossible to fault-inject deterministically. Instead, plug a **scripted model** into your adapter:

- **pi:** Register a custom provider on `createModels()` that returns predetermined assistant replies and tool calls (and can trigger `host.stop.end(new Error('crash'))` mid-stream or mid-tool!).
- **LangGraph:** Pass a fake `BaseChatModel` whose `_generate` / `_stream` returns scripted `AIMessage`s with fixed `tool_calls`.
- **OpenCode:** Pass a custom `options.fetch` (with an HTTP provider) returning scripted SSE responses.

With a scripted model, you can deterministically assert every invariant in `docs/semantics.md`:

1. Crash after tool commit → Attempt 2 skips re-running the tool.
2. Crash before tool commit → Attempt 2 re-runs the tool with the exact same `callId` (pi / LangGraph) or hands the restart notice to the model (OpenCode).
3. Cancel live vs. cancel while suspended → `root.abort()` / `interruptClaimed()` fires and the next prompt starts cleanly without resuming the cancelled turn.
4. Permanent 4xx model refusal → fails terminally without infinite retries.

## Layer 3: End-to-end tests against a real Restate server

For protocol-level behavior (heartbeats, suspension, `ctx.invocation.storage`, named signals, cancellation of suspended invocations, and SIGTERM `goAway`), run against the protocol-enabled Restate Docker image with a **short inactivity timeout** so suspension tests finish in seconds instead of minutes:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 \
  --add-host=host.docker.internal:host-gateway \
  -e RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true \
  -e RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT=3s \
  ghcr.io/restatedev/restate:session-objects-protocol
```

Pair that with `RESTATE_SESSIONS_HEARTBEAT=750` in your Node test process (`750 ms < 3000 ms / 2`) so kept-alive `ctx.working` / `ctx.stoppable` handlers beat cleanly while `ctx.suspendable` handlers suspend in ~3 seconds!

## Running the repository's full test suite

In a checkout of `restatedev/sdk-sessions` (with Node 24, `pnpm`, and Rust installed):

```sh
pnpm build
pnpm lint
pnpm --filter @restatedev/sessions test
pnpm --filter @restatedev/agents test
pnpm --filter examples test
```

Now let's peel back the covers and explore how the Explicit Recovery VM, the tiered L0/L1/`foyer` storage engine, and the embedded Turso SQL engine actually work in [Under the hood](../architecture/explicit-recovery.md).

[Upstream testing guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/testing.md) · [Sample attempt test](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/testing.test.ts) · [Semantics-to-tests map](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#8-where-each-rule-is-tested) · [E2E server tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/e2e/README.md)
