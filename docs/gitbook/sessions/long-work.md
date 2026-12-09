# Long work, cancellation, and suspension

In classic Restate handlers, `ctx.run` tells the server that local work is underway. Session objects have no `ctx.run`. Instead, you explicitly tell the runtime which stretches of JavaScript work need a live process, which can be interrupted by cancellation, and which should let the invocation **suspend** and release memory while waiting on Restate.

## The three attempt-lifetime scopes

| Scope API             | Keeps attempt alive (heartbeats)?      | Gives you an `AbortSignal`? | Typical use                                                                                            |
| --------------------- | -------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `ctx.working(fn)`     | Yes                                    | No                          | Slow local work or non-cancellable external I/O (e.g., transcoding, legacy SDKs)                       |
| `ctx.stoppable(fn)`   | Yes                                    | Yes (`signal`)              | Cancellable external I/O (`fetch(..., { signal })`), streaming LLM requests, agent turns               |
| `ctx.suspendable(fn)` | **Pauses** enclosing keep-alive scopes | No                          | Waiting on a long `ctx.rpc` or `ctx.invocation.signal(...).readAt(...)` without holding a Node process |

```ts
// Cancellable HTTP fetch kept alive by heartbeats
const report = await ctx.stoppable(async (signal) => {
  const res = await fetch(reportUrl, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
});

// Suspend while waiting for a human approval workflow (no Node memory held)
const decision = await ctx.suspendable(() => ctx.rpc(approvals, approvalId, { idempotencyKey: approvalId }).decision());
```

Remember: **scopes control attempt lifetime, not durability.** If the Node process dies mid-`fetch`, the next attempt runs line 1 again and will re-enter `ctx.stoppable`. Cache expensive results in `ctx.db` or pass an idempotency key to the external service when the operation has side effects.

## How heartbeats and inactivity timeouts work

Restate monitors every open invocation stream with an **inactivity timeout** (default **60 seconds** on the server). If an attempt sends no protocol messages for the full inactivity timeout, Restate closes the stream to reclaim resources.

The SDK automatically sends empty `HeartbeatMessage` frames whenever **`Stop.alive > 0`**, which is true when:

- At least one unpaused `ctx.working` or `ctx.stoppable` scope is active, **or**
- An async `ctx.db` operation is currently waiting on Restate.

Pending `ctx.rpc` calls, signal reads, `setTimeout`, and plain JavaScript promises do **not** increment `Stop.alive`.

### Heartbeat interval calculation

At attempt start, the SDK computes the heartbeat interval once (Rule `S-9`):

1. If `RESTATE_SESSIONS_HEARTBEAT` is set to a positive finite number (milliseconds), use it.
2. Otherwise, take `Math.floor(inactivityTimeout / 3)` from handler → object → endpoint `defaultServiceOptions` → `60_000` ms (so the default heartbeat is **20 seconds**).

The timer sends a heartbeat after one full interval of wire silence while `alive > 0` (any protocol write resets the silence clock), so silence never reaches `2 * interval`.

> **Server-only timeout warning:** If you shorten `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT` on the Restate server (for example, to `3s` in integration tests) without setting `inactivityTimeout` in SDK options, the SDK cannot see the server's setting and will keep beating every 20 s! Always set `RESTATE_SESSIONS_HEARTBEAT` to `< serverTimeout / 2` (e.g., `750` ms for a `3s` server timeout).

### The `UNKEPT` warning

If you run slow local work (like `await fetch(...)` or `await setTimeout(...)`) **without** `ctx.working` or `ctx.stoppable` and without any outstanding Restate RPC/signal, Restate will hit the inactivity timeout and shut the attempt down only to restart it immediately from line 1. The SDK detects this exact mistake — clean stream close with `Stop.alive === 0` and no outstanding Restate wait — and logs an `UNKEPT` warning telling you to wrap the work in `ctx.working` or `ctx.stoppable` (Rule `S-40`).

## Suspension: parking without holding a process

Suspension happens automatically when **two conditions hold simultaneously** for the full inactivity timeout (Rule `S-25`):

1. `Stop.alive === 0` (no active unpaused `ctx.working` / `ctx.stoppable` scopes and no pending DB write), **and**
2. At least one Restate result is outstanding (an awaited or unawaited `ctx.rpc`, or a `ctx.invocation.signal(...).readAt(...)`).

```mermaid
sequenceDiagram
    participant A1 as Attempt 1
    participant R as Restate Server
    participant C as Callee Service
    participant A2 as Attempt 2

    A1->>R: ctx.rpc(callee, key, { idempotencyKey }) inside ctx.suspendable()
    R->>C: Start callee invocation
    Note over A1,R: Stop.alive = 0 -> no heartbeats sent
    Note over R: Inactivity timeout elapses -> close stream
    R--xA1: Close input stream
    A1->>R: ShutdownMessage (processed_notifications)
    Note over A1: Attempt 1 ends and Node frees resources
    Note over R: Invocation is SUSPENDED (still holds key lock!)
    C-->>R: Callee returns result (hours later)
    R->>A2: StartMessage (attempt = 2)
    A2->>R: Re-issue ctx.rpc with same idempotencyKey
    R-->>A2: Immediate cached callee result!
    A2-->>R: EndMessage (success)
```

### How `ctx.suspendable` interacts with nested and parallel scopes

`ctx.suspendable(fn)` uses `AsyncLocalStorage` to pause **every enclosing unpinned keep-alive scope** of the same attempt until `fn` settles (Rule `S-26`). That lets an agent tool inside `ask`'s outer `ctx.stoppable` scope suspend cleanly during a long human approval.

Watch out for one subtle consequence with **parallel work**: if two tools run concurrently via `Promise.all` inside one shared `ctx.stoppable` scope and Tool A enters `ctx.suspendable`, **the shared outer scope is paused for Tool B too!** If Tool B is doing slow local HTTP/CPU work that must stay alive while Tool A waits on Restate, wrap Tool B's local work in its own `ctx.working` (or `ctx.stoppable`) scope — `ctx.suspendable` never pauses scopes opened _inside_ sibling branches or inside `fn`.

## Cancellation: delivered vs. owed

Any invocation can be cancelled via `ctx.cancel(invocationId)` (from a handler or view), the Restate CLI, or the admin API. Cancellation follows strict, deterministic rules so your code always knows whether it is being cancelled or merely shutting down for a retry.

### Default cancellation behavior

When Restate delivers a cancellation signal to a running attempt (or starts a new attempt with `StartMessage.cancelled = true`):

1. **Stop signal aborts with `CancelledError`.** Every active `ctx.stoppable` scope (even if currently paused by `ctx.suspendable`) sees `signal.aborted === true` and `signal.reason instanceof restate.CancelledError`.
2. **Pending Restate waits reject with `CancelledError`.** Any in-flight `ctx.rpc` results and `signal.readAt` promises reject immediately.
3. **In-flight calls of _this attempt_ are cancelled (Rule `S-23`).** Restate cancels any `ctx.rpc` calls initiated by _this attempt_ whose results have not arrived yet. Calls made by _earlier_ attempts (for example, a call the invocation had suspended on before being cancelled!) are **not** cancelled and continue to completion (Rule `S-24`). One-way sends (`ctx.send`, `tx.send`) are never cancelled.
4. **Delivery state becomes `delivered` or `owed` (Rules `S-18`, `S-19`):**
   - If at least one pending wait rejected **or** a `ctx.stoppable` scope is open, cancellation is **`delivered`**.
   - Otherwise (for example, cancellation arrived while the handler was running pure JS or inside `ctx.working`, or at attempt start after a suspension), cancellation is **`owed`**.
   - An **owed** cancellation is delivered by the **very next** `ctx.db` call (including `transaction` or schema open — fails _before_ executing SQL), `ctx.rpc`, `signal.readAt`, or `ctx.stoppable` entry.

### What cancellation NEVER fails

Cancellation deliberately leaves cleanup primitives intact so you can run compensation logic after catching `CancelledError` (Rule `S-20`):

- An already-in-progress `ctx.db` query or transaction (an already-begun transaction still commits unless its own body throws),
- `ctx.send`, `tx.send`, and `ctx.cancel`,
- `ctx.invocation.storage.get` / `keys` and `ctx.invocation(id).signal(...).resolve` / `reject`.

### Outcome after cancellation is delivered

Once cancellation has been delivered by any path (Rule `S-22`):

- If your handler **throws any error** (even a different error), the invocation ends with `CancelledError` (HTTP 409).
- If your handler **catches `CancelledError` and returns a value**, the invocation succeeds with that value!

```ts
checkout: async (ctx, order: Order) => {
  await ctx.db.execute(`INSERT OR IGNORE INTO orders (id, state) VALUES (?, 'active')`, [order.id]);
  try {
    return await ctx.rpc(payment, order.id, { idempotencyKey: `${order.id}:pay` }).charge(order.total);
  } catch (err) {
    if (err instanceof restate.CancelledError) {
      // Compensation runs cleanly even after cancellation was delivered
      await ctx.db.transaction(async (tx) => {
        await tx.execute(`UPDATE orders SET state = 'cancelled' WHERE id = ?`, [order.id]);
        tx.send(inventory, order.sku).release(order.id);
      });
    }
    throw err; // Ends invocation as CancelledError (409)
  }
};
```

### Opting into `explicitCancellation: true`

If you want cancellation to **only** abort `ctx.stoppable`'s `AbortSignal` — without rejecting pending RPCs, without cancelling callees, without owing cancellation to `ctx.db`, and leaving the invocation's final outcome entirely up to your handler — set `explicitCancellation: true` on the handler (or object) options:

```ts
handlers: {
  draft: {
    explicitCancellation: true,
    handler: async (ctx, prompt: string) => {
      return ctx.stoppable(async (signal) => {
        const partial = await streamUntilDoneOrAborted(prompt, signal);
        return { text: partial, stoppedEarly: signal.aborted };
      });
    },
  },
}
```

## Attempt end fencing and `attemptCompletedSignal`

When an attempt ends — due to shutdown, suspension, SIGTERM (`goAway`), or VM failure — the runtime executes a strict teardown sequence (Rules `S-12`–`S-15`):

1. If the stop signal has not already aborted, it aborts with `AttemptShutDown` (or `AttemptFailed`).
2. `ctx.request.attemptCompletedSignal` aborts. (Note: if the stop signal already aborted earlier with `CancelledError`, `attemptCompletedSignal` is the **only** signal that tells you the attempt itself just died during cleanup!)
3. All pending `ctx.rpc` and signal promises reject with the same end error.
4. `ctx.db` is fenced immediately in JS: any further `ctx.db` call never reaches the native addon and rejects with `'the database is closed'` / `AttemptShutDown`. `ctx.send` and `ctx.cancel` drop silently, and whatever the handler eventually returns or throws is ignored.

## Instrumenting work with `ctx.span`

Use `ctx.span(name, fn)` to group work into a named bar in Restate's invocation waterfall UI (Rule `S-39`):

```ts
const reservation = await ctx.span('reserve', () =>
  ctx.rpc(stock, sku, { idempotencyKey: `${id}:reserve` }).reserve(qty),
);
```

All `ctx.rpc`, `ctx.send`, `ctx.cancel`, `ctx.invocation` operations, nested `ctx.span` calls, and `ctx.db` commits triggered while `fn` is on the async call stack are automatically nested under that span via `AsyncLocalStorage`. If `fn` throws, the span records the error code and message. In unit tests without a VM, `ctx.span` is a zero-overhead passthrough.

Next, learn how to store invocation-private state and exchange named signals between invocations in [Invocation storage and signals](signals.md).

[Long work guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/long-work.md) · [Cancellation guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/cancellation.md) · [Keep-alive & cancellation spec](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#keep-alive) · [Attempt driver](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/src/driver.ts)
