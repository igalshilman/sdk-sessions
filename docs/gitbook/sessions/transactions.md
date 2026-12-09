# Transactions and retry safety

Because session objects use **explicit recovery**, a handler starts from its very first line on every attempt. Writing handlers that are safe to re-run from line 1 is the single most important skill in this SDK.

## Autocommit vs. `ctx.db.transaction`

Outside a transaction, **every standalone `ctx.db.execute` commits independently** and waits for Restate to acknowledge the atomic group before resolving. That has two consequences:

1. **Atomicity:** Two separate `ctx.db.execute` calls are two separate commits. If Node crashes between them, Attempt 2 observes the first write without the second.
2. **Latency:** Each standalone write incurs one round trip to Restate. Grouping related writes into `ctx.db.transaction(async (tx) => { ... })` pays **one** commit round trip regardless of how many SQL statements run inside the body.

Use `ctx.db.transaction` whenever multiple statements represent one logical transition — or whenever you want to attach outbound `tx.send(...)` messages to a database commit (covered in [Calls, sends, and commit](communication.md)).

```ts
const result = await ctx.db.transaction(async (tx) => {
  await tx.execute('UPDATE accounts SET balance = balance - ? WHERE id = ?', [amount, from]);
  await tx.execute('UPDATE accounts SET balance = balance + ? WHERE id = ?', [amount, to]);
  const updated = await tx.get<{ balance: number }>('SELECT balance FROM accounts WHERE id = ?', [from]);
  if (!updated || updated.balance < 0) {
    // Throwing rolls back BOTH updates cleanly
    throw new restate.TerminalError('Insufficient funds');
  }
  return updated.balance;
});
```

If the callback throws (whether a `TerminalError`, a SQL error, or a retryable error), the engine rolls back the entire transaction and discards any queued `tx.send(...)` messages.

## The golden pattern: record the outcome with the mutation

Suppose a handler credits an account. Even inside a transaction, consider what happens if Node dies **immediately after Restate acknowledges the commit**, before the HTTP/2 response finishes sending the return value back to Restate:

```mermaid
sequenceDiagram
    participant R as Restate Server
    participant A1 as Attempt 1
    participant DB as Key SQLite State
    participant A2 as Attempt 2

    R->>A1: StartMessage (attempt = 1, id = inv_99)
    A1->>DB: BEGIN -> lookup receipt -> none
    A1->>DB: UPDATE account + INSERT receipt -> COMMIT
    DB-->>A1: Commit acknowledged!
    Note over A1: Node process killed (OOM / SIGKILL) before returning!
    R->>A2: StartMessage (attempt = 2, id = inv_99)
    A2->>DB: BEGIN -> lookup receipt -> FOUND!
    A2->>A2: Validate matching input & return stored receipt
    A2-->>R: EndMessage (same balance!)
```

Without a receipt check, Attempt 2 would credit the account a **second time**! With a receipt recorded in the **same transaction** as the mutation, Attempt 2 sees the committed receipt, verifies the input matches, and returns the exact original answer — even if other invocations later modified the balance:

```ts
interface Grant {
  id: string;
  amount: number;
}

const wallet = restate.sessionObject({
  name: 'wallet',
  schema: [
    'CREATE TABLE account (id INTEGER PRIMARY KEY CHECK (id = 1), balance INTEGER NOT NULL)',
    'INSERT INTO account (id, balance) VALUES (1, 0)',
    'CREATE TABLE receipts (id TEXT PRIMARY KEY, amount INTEGER NOT NULL, balance_after INTEGER NOT NULL)',
  ],
  handlers: {
    credit: async (ctx, grant: Grant) => {
      if (!Number.isInteger(grant.amount) || grant.amount <= 0) {
        throw new restate.TerminalError('Amount must be a positive integer');
      }

      return ctx.db.transaction(async (tx) => {
        const prior = await tx.get<{ amount: number; balance_after: number }>(
          'SELECT amount, balance_after FROM receipts WHERE id = ?',
          [grant.id],
        );
        if (prior) {
          if (prior.amount !== grant.amount) {
            throw new restate.TerminalError('Grant ID already used for a different amount');
          }
          return prior.balance_after;
        }

        await tx.execute('UPDATE account SET balance = balance + ? WHERE id = 1', [grant.amount]);
        const row = await tx.get<{ balance: number }>('SELECT balance FROM account WHERE id = 1');
        if (!row) throw new restate.TerminalError('Account missing');

        await tx.execute('INSERT INTO receipts (id, amount, balance_after) VALUES (?, ?, ?)', [
          grant.id,
          grant.amount,
          row.balance,
        ]);
        return row.balance;
      });
    },
  },
});
```

### Choosing the right receipt key

| Scope of deduplication                         | Key to store in `receipts.id`                                          | Protects against                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Single invocation across retries**           | `ctx.request.id`                                                       | Crashes, suspensions, deployment rollovers, and network blips during one Restate invocation                                       |
| **Logical business action across invocations** | Caller-supplied operation ID (e.g. `grant.id`, `orderId`, `messageId`) | Client timeouts, webhook redeliveries, or repeated requests arriving past Restate's ingress idempotency retention (default 1 day) |

Whenever you deduplicate on a caller-supplied ID, **check that the stored parameters match the incoming request** (like `prior.amount !== grant.amount` above). Silently returning success for a conflicting payload hides client bugs.

## Multi-step handlers: state machines in SQL

When a handler orchestrates several stages — say, recording an order, reserving inventory in another service, charging a card, and scheduling shipment — represent each stage cleanly in SQL and combine it with keyed RPCs:

```ts
// Step 1: idempotently record the order
await ctx.db.execute(`INSERT OR IGNORE INTO orders (id, sku, quantity, status) VALUES (?, ?, ?, 'pending')`, [
  id,
  input.sku,
  input.quantity,
  'pending',
]);

// Step 2: reserve stock via a keyed RPC (attaches to existing call on retry)
const reservation = await ctx.rpc(stock, input.sku, { idempotencyKey: `${id}:reserve` }).reserve(input.quantity);

// Step 3: atomically transition status and schedule downstream work
await ctx.db.transaction(async (tx) => {
  const row = await tx.get<{ status: string }>('SELECT status FROM orders WHERE id = ?', [id]);
  if (row?.status === 'confirmed') return;

  await tx.execute(`UPDATE orders SET status = 'confirmed', reservation = ? WHERE id = ?`, [reservation.id, id]);
  tx.send(orders, ctx.key, { delay: { seconds: 30 } }).ship(id);
});
```

Walk through a crash at **every possible line**:

- Crash before Step 1 commits → Attempt 2 inserts the row and proceeds.
- Crash after Step 1, before Step 2 finishes → Attempt 2 skips the duplicate insert (`INSERT OR IGNORE`) and attaches to the same `stock/reserve` invocation via `${id}:reserve`.
- Crash after Step 2, before Step 3 commits → Attempt 2 gets the cached reservation result from Restate and runs Step 3.
- Crash after Step 3 commits, before returning → Attempt 2 sees `status === 'confirmed'` and returns without scheduling a second `ship` message!

## Ordering, re-entrancy, and deadlock traps

The SQLite session is single-connection and serializes all operations strictly in call order, even when you pass multiple queries to `Promise.all`:

```ts
// Safe: both queries execute in deterministic order on the connection
const [items, total] = await Promise.all([
  ctx.db.query('SELECT * FROM items ORDER BY id'),
  ctx.db.get<{ n: number }>('SELECT count(*) AS n FROM items'),
]);
```

However, **four rules inside `ctx.db.transaction` will bite you if violated**:

1. **Always use `tx`, never the outer `ctx.db`, inside the callback.** The SDK tracks active transactions via `AsyncLocalStorage`. Calling `ctx.db.*` from inside a transaction callback immediately throws a `TerminalError` (`SqlError`) rather than deadlocking.
2. **Do not await work started _before_ the transaction if that work calls `ctx.db`.** If you fire `const p = ctx.db.query(...)` without awaiting it, then enter `ctx.db.transaction(async (tx) => { await p; })`, the outer `ctx.db` call is queued behind the transaction (or the transaction behind it) and can deadlock. Always `await` prior database calls before opening a transaction.
3. **Never run manual `COMMIT`, `END`, or `ROLLBACK` SQL inside a transaction body.** The SDK owns transaction boundaries; manual transaction control poisons the session and fails with `SqlError`.
4. **Do not save or reuse `tx` after the callback settles.** The `tx` handle expires as soon as the callback resolves or rejects; calling `tx.execute(...)` or `tx.send(...)` from a background promise later throws a `TerminalError`.

## Keep transaction boundaries short

Avoid doing slow external HTTP calls, LLM requests, or `ctx.rpc` calls inside a `ctx.db.transaction` callback whenever possible:

- While a transaction is open, the SQLite session holds uncommitted dirty pages in RAM (capped at 256 MiB per session).
- If the external call succeeds and the transaction later rolls back, the external effect cannot be undone automatically.
- If the process crashes while waiting on an external call inside a transaction, all uncommitted SQL work is lost.

Instead, follow the **short-transaction sandwich**:

1. Commit a durable intent row (or read state) in a short transaction.
2. Perform the external call or keyed `ctx.rpc` _outside_ the transaction.
3. Commit the result (and any `tx.send` follow-up messages) in a second short transaction.

Next, see how `ctx.rpc`, `ctx.send`, and `tx.send` coordinate across services in [Calls, sends, and commit](communication.md).

[Upstream retries](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/retries.md) · [Transaction contract](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/database.md#order-and-transactions) · [Transaction tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/test/transaction.test.ts)
