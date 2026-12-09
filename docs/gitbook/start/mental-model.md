# The mental model

Before writing code, it helps to build a crisp picture of what a session object is, what Restate guarantees for it, and what changes compared to classic durable execution or a conventional web server.

## One object, many isolated keys

Suppose you define a session object named `assistant`. Every request to it targets a specific **key**, such as `assistant/alice/chat` or `assistant/bob/chat`.

Each key owns two things:

1. **A private SQLite-compatible database (`ctx.db`).** Alice's tables, rows, and indexes are completely isolated from Bob's. There is no shared global table to partition, no `WHERE tenant_id = ?` predicate to forget, and no cross-key lock contention.
2. **An exclusive handler queue.** Restate runs at most one exclusive **handler** at a time for a given key. While `assistant/alice/chat` is running (or suspended waiting for an approval), a second request to `assistant/alice/chat` waits in Alice's queue. Meanwhile, `assistant/bob/chat` runs completely in parallel, and read-only **views** on `assistant/alice` can read committed snapshots concurrently without waiting for the queue.

```mermaid
flowchart TB
    O["Session Object: assistant"] --> KA["Key: alice"]
    O --> KB["Key: bob"]

    KA --> QA["Exclusive Queue (FIFO)"]
    QA --> HA["Active Handler (read + write)"]
    HA --> DA[("alice SQLite DB")]
    VA["Concurrent View (read-only snapshot)"] --> DA

    KB --> QB["Exclusive Queue (FIFO)"]
    QB --> HB["Active Handler (read + write)"]
    HB --> DB[("bob SQLite DB")]
```

## Explicit recovery vs. replay

If you have used Restate's classic Virtual Objects or Workflows (`@restatedev/restate-sdk`), you are used to **replay-based** durable execution: every `ctx.run`, `ctx.sleep`, or `ctx.serviceClient` call appends an entry to a journal, and after a crash the SDK replays your handler against that journal, returning recorded results without re-running past steps.

Session objects do **not** use journal replay. They run on Restate's **Explicit Recovery Protocol** (`EXPLICIT_RECOVERY`):

| Dimension              | Classic Virtual Object (Replay)                                        | Session Object (Explicit Recovery)                                                         |
| ---------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| State model            | Key-value (`ctx.get` / `ctx.set`)                                      | Full relational SQLite database per key (`ctx.db`) + optional named databases              |
| On crash or restart    | Replays journal entries in order; requires deterministic handler code  | Starts from line 1 with zero replay; reads committed SQL state                             |
| Side-effect durability | `ctx.run(...)` journals return values                                  | Commit a SQL receipt, or use keyed `ctx.rpc` / transactional `tx.send`                     |
| Third-party runtimes   | Hard to wrap non-deterministic SDKs (LLM loops, graphs, Effect fibers) | Runs any async TypeScript runtime freely; only committed DB state and Restate calls matter |
| Outbox messaging       | Separate `ctx.objectSendClient` journal entry                          | `tx.send(...)` commits atomically with SQL writes in one Restate atomic group              |
| Long local work        | Inside `ctx.run`                                                       | Inside `ctx.working` or `ctx.stoppable` (heartbeat keep-alive)                             |

This single design choice — **explicit recovery over durable SQL** — is why an entire agent framework like pi, LangGraph, or OpenCode can run directly inside a handler without fighting nondeterminism errors.

## The six core terms

Keep these six boundaries separate when reading code, logs, or Restate's UI:

| Term               | Identity                                | Lifetime and ownership                                                                                                         |
| ------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Session object** | Registered service name (`assistant`)   | Schema steps, exclusive handlers, read-only views, and service options                                                         |
| **Key**            | Service name + key (`assistant/alice`)  | One SQLite database (plus optional named databases) and one exclusive invocation queue                                         |
| **Invocation**     | `ctx.request.id`                        | One durable request to a handler or view; owns its retry loop, invocation storage, and named signals                           |
| **Attempt**        | `ctx.request.attempt` (1, 2, 3...)      | One live execution of that invocation in a Node process; owns local variables, `ctx.db` handle, and abort signals              |
| **Conversation**   | Key + framework thread/session          | Durable prompts, model replies, tool calls, and framework state stored in SQL                                                  |
| **Turn**           | `requestId` (default: `ctx.request.id`) | One framework `ask(...)` call from a submitted prompt to a settled answer, spanning one or more model requests and tool rounds |

## What survives an attempt — and what does not

When an attempt crashes, gets preempted by a deployment rollover (`SIGTERM`), or suspends while waiting on a remote call, Restate eventually starts a **new attempt** of the same invocation:

```mermaid
sequenceDiagram
    participant R as Restate Server
    participant A1 as Attempt 1 (Node A)
    participant DB as Key SQLite State
    participant A2 as Attempt 2 (Node B)

    R->>A1: StartMessage (attempt = 1, id = inv_123)
    A1->>DB: COMMIT step 1 (row inserted)
    Note over A1: Process crashes before step 2!
    Note over A1: Local variables, timers, open promises are GONE
    R->>A2: StartMessage (attempt = 2, id = inv_123)
    A2->>DB: Read committed state -> sees step 1!
    A2->>DB: Skip step 1, COMMIT step 2
    A2-->>R: EndMessage (success)
```

- **Lost on attempt end:** All JavaScript heap state (variables, closures, in-memory caches, timers), any uncommitted SQL transaction, and any in-flight HTTP stream.
- **Preserved across attempts:** Every committed SQL statement or transaction in `ctx.db`, every value written to `ctx.invocation.storage`, every signal delivered to `ctx.invocation.signal(...)`, and every completed `ctx.rpc` / `tx.send` that used a stable `idempotencyKey` (within Restate's retention window).

## Three ways requests return to the same conversation

Most bugs in stateful and agent applications come from conflating these three paths:

1. **A retry of the same invocation** (`attempt` increments from `1` to `2`, same `ctx.request.id`). The handler runs from line 1 again. Any SQL receipt or agent turn keyed on `ctx.request.id` sees the progress already committed by attempt 1 and resumes instead of duplicating work.
2. **A new invocation carrying the same logical operation ID** (new `ctx.request.id`, same application `requestId` or domain `grantId`). For example, a browser timed out and re-submitted the same chat message with the same client-generated ID. Keying the SQL receipt or `ask(..., { requestId })` on the client's stable ID lets the new invocation locate and return the existing result.
3. **A new invocation carrying a new logical ID** (new `ctx.request.id`, new `requestId`). This starts the next turn in the same key's conversation, reading all history committed by earlier turns.

## Four mental-model consequences that prevent surprises

1. **A suspended invocation still owns the key.** If `assistant/alice/chat` suspends while waiting for a human to approve a tool call, Node releases the process resources, _but_ Restate keeps Alice's exclusive lock held. A second chat request to `alice` queues behind it; read-only views and independent services (like an approval workflow) remain fully responsive.
2. **An attempt can end while JavaScript keeps running.** When Restate closes an attempt stream (on suspension or shutdown), the SDK immediately fences `ctx.db`, rejects pending `ctx.rpc` promises, and aborts `ctx.request.attemptCompletedSignal`. Uncooperative JS code that ignores `AbortSignal` may finish executing in Node, but nothing it returns or calls can reach Restate.
3. **Views see a point-in-time snapshot, not live uncommitted writes.** A view reads the committed database head as of when the view invocation started. To see newer commits, invoke the view again.
4. **External side effects require explicit identity.** Because explicit recovery does not replay a journal, calling a third-party API or another Restate service without an idempotency key will execute again on retry. Pair every external effect with either a Restate `idempotencyKey`, a transactional `tx.send`, or a domain receipt.

With the mental model in place, let's build and run your first session object in [Your first session object](first-session.md).

[Upstream concepts](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/concepts.md) · [Semantics specification](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md)
