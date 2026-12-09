# Calls, sends, and commit

Session objects rarely live alone. They reserve inventory in another session object, trigger classic Restate services or workflows, schedule delayed follow-ups to themselves, and notify downstream consumers. The SDK gives you three distinct communication primitives — choosing the right one determines whether your system is retry-safe and free of dual-write races.

## Comparing the three communication APIs

| Primitive                              | Available on                   | Waits for result?  | Atomic with SQL commit?                   | Behavior on handler retry                                                              |
| -------------------------------------- | ------------------------------ | ------------------ | ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `ctx.rpc(target, ...).handler(input)`  | Handler, View                  | Yes (`Promise<O>`) | No (fires immediately)                    | Re-issues the call. Pass `idempotencyKey` to attach to the existing callee invocation. |
| `ctx.send(target, ...).handler(input)` | Handler only                   | No (`void`)        | No (fires immediately)                    | Re-issues the send. Pass `idempotencyKey` to deduplicate within retention.             |
| `tx.send(target, ...).handler(input)`  | Transaction (`tx`) on `ctx.db` | No (`void`)        | **Yes** (same atomic group as SQL commit) | Dispatched once when the transaction commits; rolled back if the transaction aborts.   |

## Typed calls, keyed targets, and `remote` handles

For a **stateless service**, pass `(target, options?)`. For a **session object, virtual object, or workflow**, pass `(target, key, options?)`. Passing a key to a stateless service or omitting a key for an object/workflow throws a `TerminalError` immediately.

```ts
// Call a keyed session object or virtual object
const receipt = await ctx
  .rpc(inventory, sku, { idempotencyKey: `${ctx.request.id}:reserve` })
  .reserve({ orderId: ctx.key, count });

// Call a stateless service
const quote = await ctx.rpc(shipping, { idempotencyKey: `${ctx.request.id}:quote` }).estimate({ destination, weight });

// Fire-and-forget immediate send (supports optional delay)
ctx.send(audit, { idempotencyKey: `${ctx.request.id}:audit`, delay: { seconds: 5 } }).log({
  orderId: ctx.key,
  event: 'reserved',
});
```

### Calling services in another deployment with `restate.remote`

When the target service lives in a different repository or deployment and you do not want to bundle its implementation, import its TypeScript **type only** and construct a lightweight handle with `restate.remote`:

```ts
import * as restate from '@restatedev/sessions';
import type { inventory as InventoryService } from '../inventory/index.ts';

const inventory = restate.remote.object<typeof InventoryService>('inventory');

// Fully type-checked RPC without importing inventory's runtime code
const res = await ctx.rpc(inventory, sku, { idempotencyKey: `${ctx.request.id}:reserve` }).reserve(1);
```

`restate.remote` offers `.service<T>(name)`, `.object<T>(name)`, and `.workflow<T>(name)`. Passing a `remote` handle to `restate.serve(...)` or `restate.connect(...)` throws an error at startup so you can never accidentally try to host a stub.

### Literal (untyped) targets and custom serdes

When the service or handler name is chosen dynamically at runtime, pass a literal target object directly:

```ts
const reply = await ctx.rpc<{ ok: boolean }>({
  service: targetService,
  key: targetKey, // omit for stateless services
  handler: targetMethod,
  input: payload,
  idempotencyKey: `${ctx.request.id}:dynamic`,
  headers: { 'x-trace-origin': 'router' },
  // inputSerde / outputSerde default to restate.serde.json
});
```

## Idempotency keys: rules and traps

Unlike classic replay-based Restate handlers, **explicit recovery never synthesizes an idempotency key for you** (Rule `S-29`). If you call `ctx.rpc(billing).charge(50)` without an `idempotencyKey` and your handler crashes before finishing, Attempt 2 starts a **brand-new** `billing/charge` invocation!

Follow four rules when constructing idempotency keys:

1. **Always supply `idempotencyKey` for any non-idempotent `ctx.rpc` or `ctx.send`.**
2. **Scope the key to one specific call site and operation.** Include a stable root (`ctx.request.id` for per-invocation calls, or a domain/tool call ID when retries may span invocations) plus a distinct suffix (`:reserve`, `:charge`, `:notify`).
3. **Never reuse the same keyed client for two calls to the same handler.** Calling `const client = ctx.rpc(stock, sku, { idempotencyKey: key }); await client.reserve(1); await client.reserve(2);` maps **both** calls to the first invocation — even though the second payload differs!
4. **Remember the retention window.** Restate's default idempotency key retention is **1 day** (configurable per service). If a logical retry can arrive days later (for example, a human-in-the-loop approval or client retry), keep a durable **domain receipt** in the callee's SQL database too.

Passing an empty string `""` as `idempotencyKey` is rejected immediately with a `TerminalError` (HTTP 400 `InvalidInput`) without sending anything on the wire.

## Atomic outbox with `tx.send`

One of the hardest problems in distributed systems is updating a database and sending a message atomically: if you commit the database first and crash before sending, the message is lost; if you send first and the database rolls back, a phantom message escapes.

Session objects eliminate this problem natively. Any `tx.send(...)` called inside `ctx.db.transaction` is buffered until the callback returns and then emitted inside the **same Restate `AtomicGroup`** as the SQLite page writes and `v22/head` update:

```ts
await ctx.db.transaction(async (tx) => {
  const existing = await tx.get('SELECT 1 FROM orders WHERE id = ?', [orderId]);
  if (existing) return;

  await tx.execute('INSERT INTO orders (id, sku, state) VALUES (?, ?, ?)', [orderId, sku, 'open']);
  tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire(orderId);
  tx.send(notifications).orderCreated({ orderId, customer: ctx.key });
});
```

```mermaid
sequenceDiagram
    participant H as Handler
    participant TX as SQL Transaction
    participant VM as Explicit Recovery VM
    participant R as Restate Server

    H->>TX: INSERT INTO orders ...
    H->>TX: tx.send(orders, key, { delay: 30m }).expire(orderId)
    H->>TX: tx.send(notifications).orderCreated(...)
    alt Callback returns normally
        TX->>VM: Begin AtomicGroup (pages + v22/head + 2 sends)
        VM->>R: Single AtomicGroup action
        R-->>VM: Applied atomically (all or nothing!)
        VM-->>H: transaction() resolves
        Note over R: Delivers notifications immediately & expire in 30m
    else Callback throws or constraint fails
        TX->>TX: Roll back SQL pages & discard buffered sends
        Note over R: Nothing written, nothing sent!
    end
```

### Nuances of `tx.send` to know

- **Always pair `tx.send` with a SQL receipt check.** `tx.send` guarantees that _one_ commit produces _one_ set of sends — it does not stop Attempt 2 from running a _second_ transaction if Attempt 1 died right after the commit was acknowledged! Checking `SELECT 1 FROM orders WHERE id = ?` inside the same transaction ensures the second attempt returns early and emits nothing.
- **Write-less transactions with `tx.send`.** If a transaction executes no SQL writes (only reads and `tx.send`), the SDK emits those sends in a standalone atomic group (`commit_alone`). Because no SQL row changed to record the send, retries _will_ reach that transaction again unless you either write a receipt row or give every `tx.send` a stable `idempotencyKey`.
- **Delay starts at commit.** `{ delay: { minutes: 30 } }` is computed when the atomic group commits. Negative or non-finite delays throw a `TerminalError` (400) immediately.
- **Invalid send input rolls back SQL.** If a `tx.send` carries invalid input (such as an empty `idempotencyKey`), the atomic group is aborted, the SQL changes roll back, and `transaction()` rejects with a `TerminalError`.
- **Not allowed on views or named databases.** Calling `tx.send` inside a named database (`database(ctx.db, name)`) or after the transaction callback finishes throws a `TerminalError`.
- **Do not confuse `ctx.send` with `tx.send` inside a transaction.** Calling the outer `ctx.send(...)` inside a transaction callback still fires _immediately_ — it will **not** roll back if the transaction throws!

## Calling Restate workflows across retries and suspensions

Restate workflows have two kinds of handlers:

- The one-time **`run`** handler (can only be invoked once per workflow key; calling it a second time fails with `TerminalError: "the workflow method was already invoked"`).
- **Shared** handlers (can be called repeatedly and can await durable promises like `ctx.promise('decision')`).

Because a suspended or retrying session handler re-executes from line 1 and re-issues its `ctx.rpc`, **never await a workflow's `run` handler across a suspension or retry boundary unless you guard it with a receipt**. Instead, await a **shared** handler on the workflow with a stable `idempotencyKey` — on resume, Restate attaches cleanly to the existing shared-handler invocation and returns the resolved durable promise. See [Approvals and long waits](../agents/signals.md) for a complete runnable workflow approval example.

Next, learn how to control attempt lifetimes, heartbeats, cancellation, and suspension in [Long work, cancellation, and suspension](long-work.md).

[Calls and sends guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/calls-and-sends.md) · [Invocation action semantics](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#calls-and-sends-across-attempts) · [Call signatures](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/src/calls.ts)
