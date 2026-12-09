# SQL, views, and schema changes

Every session object key owns a private SQLite-compatible database exposed on `ctx.db`. It runs an embedded SQL engine (Turso/Limbo) inside the native Rust addon, backed by Restate object state and an optional object-store tier. You write standard parameterized SQLite SQL — tables, indexes, joins, JSON functions, CTEs, triggers, and transactions — with zero connection pools or external database servers to operate.

## Reading and writing with `ctx.db`

Exclusive handlers receive a `Database` (read + write + transactions). Read-only views receive a `DatabaseReader` (read methods only).

| Method                         | Available on               | Returns                   | Notes                                                                       |
| ------------------------------ | -------------------------- | ------------------------- | --------------------------------------------------------------------------- |
| `query<T = Row>(sql, params?)` | Handler, View, Transaction | `Promise<T[]>`            | Named columns as plain objects; duplicate column names fail with `SqlError` |
| `get<T = Row>(sql, params?)`   | Handler, View, Transaction | `Promise<T \| undefined>` | First row of a query, or `undefined` if no rows                             |
| `values(sql, params?)`         | Handler, View, Transaction | `Promise<SqlValue[][]>`   | Positional rows (avoids column-name collisions and object allocation)       |
| `execute(sql, params?)`        | Handler, Transaction       | `Promise<void>`           | Statement with no rows; commits immediately when outside a transaction      |
| `transaction<T>(body)`         | Handler only               | `Promise<T>`              | Atomic SQL transaction plus optional `tx.send(...)` messages                |

Always bind user inputs through `?` positional parameters rather than string interpolation, and alias expressions or duplicate column names in `query` / `get`:

```ts
const summary = await ctx.db.get<{ count: number; total: number }>(
  `SELECT count(*) AS count, coalesce(sum(amount), 0) AS total
   FROM ledger
   WHERE category = ?`,
  [category],
);
```

### SQLite to TypeScript type mapping

Parameters accept `SqlParam = null | number | bigint | string | Uint8Array | boolean` (an `undefined` parameter binds as `NULL`). Query results return `SqlValue = null | number | bigint | string | Uint8Array`:

| SQLite storage class | Returned in TypeScript                      | Accepted as parameter                                     | Caveats                                                                                    |
| -------------------- | ------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `NULL`               | `null`                                      | `null` or `undefined`                                     | —                                                                                          |
| `INTEGER`            | `number` if in `±(2^53 - 1)`, else `bigint` | `number`, `bigint` (signed 64-bit), `boolean` (`0` / `1`) | `JSON.stringify` rejects `bigint` — cast or stringify large integers before returning JSON |
| `REAL`               | `number`                                    | `number`                                                  | Non-integral numbers and integers with `\|n\| >= 9.2e18` bind as `REAL`                    |
| `TEXT`               | `string`                                    | `string`                                                  | Valid UTF-8                                                                                |
| `BLOB`               | `Buffer` (`Uint8Array` subclass)            | Any `Uint8Array`                                          | `Buffer` serializes as `{ type: "Buffer", data: [...] }` in JSON unless base64-encoded     |

### Eager vs. lazy database opening

Exclusive handlers **eagerly** begin opening `ctx.db` as soon as the attempt starts (Rule `S-7`), overlapping storage initialization with input deserialization and early handler logic. Views and named databases open **lazily** on their first SQL call — so a view that only calls `ctx.cancel(id)` never touches SQLite at all.

## Views and snapshot isolation

A **view** is a shared (concurrent) handler declared under `views: { ... }`. Views run in parallel with an active exclusive handler and with each other.

A view's `ViewContext` exposes only `{ key, request, db, rpc, cancel }` — no `execute`, no `transaction`, no `send`, no `working`/`stoppable`/`suspendable`, and no `invocation`. The engine sets `PRAGMA query_only = 1` on the view's SQL session AND marks the underlying store read-only, so even a write statement disguised inside `ctx.db.query('INSERT ... RETURNING *')` is rejected as a terminal SQL error.

### Every view reads one fixed snapshot

When Restate starts a view invocation, it preloads the key's committed head (`v22/head`) in the `StartMessage`. The view opens its database at **that exact head** — even though opening is lazy and may happen after a writer commits a newer version:

```mermaid
sequenceDiagram
    participant W as Exclusive Writer
    participant S as Key Storage
    participant V1 as View 1
    participant V2 as View 2

    W->>S: Commit version 1 (head = v1)
    Note over V1: View 1 starts (preloads head = v1)
    W->>S: Commit version 2 (head = v2)
    V1->>S: First query opens head = v1
    S-->>V1: Reads consistent snapshot v1
    Note over V2: View 2 starts (preloads head = v2)
    V2->>S: Query opens head = v2
    S-->>V2: Reads consistent snapshot v2
```

Two practical rules follow from this snapshot model:

1. **Invoke a fresh view to see newer writes.** Polling inside a single long-lived view will always see the same frozen snapshot.
2. **Keep views short.** The storage engine retains the **last two checkpoints** (current checkpoint + previous checkpoint and their tails). If writers produce two or more new checkpoints while a view is still reading an old snapshot, garbage collection may delete the old snapshot's packs, causing the view to fail with a retryable storage error (`"... is gone"`). Restate will retry the view on a fresh snapshot, so short views succeed reliably.

## Evolving schemas safely

Declare your schema as an ordered array of `Step` items on `sessionObject({ schema: [...] })`. Each step is either a **SQL string** or an **async migration function** `(tx: DatabaseWriter) => Promise<void>`:

```ts
const ledger = restate.sessionObject({
  name: 'ledger',
  schema: [
    // Step 0: initial table
    `CREATE TABLE entries (
       id TEXT PRIMARY KEY,
       amount INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    // Step 1: add a nullable column later
    `ALTER TABLE entries ADD COLUMN category TEXT`,
    // Step 2: async data backfill in the same migration transaction
    async (tx) => {
      const rows = await tx.query<{ id: string; amount: number }>('SELECT id, amount FROM entries');
      for (const row of rows) {
        const category = row.amount >= 0 ? 'credit' : 'debit';
        await tx.execute('UPDATE entries SET category = ? WHERE id = ?', [category, row.id]);
      }
    },
  ],
  handlers: {/* ... */},
});
```

### How schema application works

- **Appending is the only safe evolution.** The SDK tracks how many steps have been applied per key. When an exclusive handler opens a key, it runs any steps beyond the recorded version inside a single transaction and commits the schema changes and version bump together.
- **Never edit or reorder an existing step.** Keys that already ran step `0` will not re-run it — editing step `0` leaves old keys on the old layout and new keys on the new layout. Always append a new step to the end of the array.
- **Zero-write views on untouched keys.** If a view queries a brand-new key that no writer has ever initialized, the SDK runs the `schema` steps inside the view's ephemeral in-RAM SQL session so `SELECT` queries find empty tables instead of failing with `no such table`. Those ephemeral tables are discarded when the view ends; nothing is written to Restate.
- **No handler span.** The initial schema commit runs automatically before your handler body begins and is not nested under any `ctx.span`.

## Named databases beside `ctx.db`

For libraries and framework integrations that need complete schema isolation from user tables — such as `@restatedev/agents/opencode`, which manages its own migration table — `@restatedev/sessions/internal` provides `database(ctx.db, name)`:

```ts
import { database } from '@restatedev/sessions/internal';

const sideDb = database(ctx.db, 'opencode');
await sideDb.execute('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
```

Key properties of named databases:

- Stored under separate keys of the **same Restate virtual object** (`v22/db/<name>/...`), sharing the key's exclusive queue and lifecycle without colliding with `ctx.db`'s tables or migrations.
- Name must match `/^[\w.-]{1,64}$/`.
- Opens lazily on first use, does **not** run the session object's `schema`, and **cannot** call `tx.send` inside its transactions (throws `TerminalError`).
- Named databases are closed and saved before `ctx.db` when the handler settles.

## Error classification: terminal SQL errors vs. retryable storage errors

Understanding which database errors fail the invocation permanently and which trigger Restate retries is critical:

| Failure category              | Examples                                                                                                                                                                                                                                                       | Surfaced error                                         | Restate behavior                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| **SQL / usage error**         | Syntax error, `UNIQUE` / `CHECK` / `FOREIGN KEY` constraint violation, duplicate column names in `query`/`get`, unbindable parameter, `ctx.db` called inside a `transaction` callback, write in a view, database exceeding 10 GiB (`database or disk is full`) | `TerminalError` with `err.cause.name === 'SqlError'`   | **No retry.** Fails the invocation immediately (earlier commits remain durable). |
| **Storage / transport error** | Transient object store timeout, stale view snapshot (`"... is gone"`), network hiccup to Restate                                                                                                                                                               | Plain `Error` (non-terminal)                           | **Retried** by Restate with backoff.                                             |
| **Attempt ended**             | Shutdown / suspension closed the attempt mid-query                                                                                                                                                                                                             | `AttemptShutDown` or `Error('the database is closed')` | Attempt terminates silently; Restate suspends or restarts cleanly.               |

Notice that `SqlError` itself is not exported as a class; inspect `err.cause` when catching SQL failures inside a handler:

```ts
try {
  await ctx.db.execute('INSERT INTO users (email) VALUES (?)', [email]);
} catch (err) {
  if (err instanceof restate.TerminalError && err.cause instanceof Error && err.cause.name === 'SqlError') {
    if (err.cause.message.includes('UNIQUE constraint failed')) {
      return { status: 'already_exists' };
    }
  }
  throw err;
}
```

Next, let's examine how to combine statements atomically and write retry-safe handlers in [Transactions and retry safety](transactions.md).

[Database guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/database.md) · [View snapshot rules](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/views.md) · [Schema implementation](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/src/schema.ts)
