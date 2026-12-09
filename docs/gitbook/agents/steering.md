# Stopping a turn

Users frequently change their mind mid-generation — cancelling a runaway tool loop, stopping a slow reasoning turn, or abandoning a stuck approval. Because a new `chat` request queues behind the active turn (and current adapters have no mid-turn steering API), stopping an active turn works by **cancelling its Restate invocation** and then submitting a fresh prompt.

## The send-and-stop pattern

To cancel an invocation, you need its **Restate invocation ID** while it is still running. Submit chat turns asynchronously via `/send` so Restate immediately returns `{ invocationId, status }`, then cancel via either a **read-only view** or your authorized application backend:

```mermaid
sequenceDiagram
    participant U as Browser / App Backend
    participant R as Restate Ingress
    participant V as Stop View (concurrent)
    participant A as Active Chat Attempt

    U->>R: POST /assistant/alice/chat/send (idempotency-key)
    R-->>U: { invocationId: "inv_abc" }
    R->>A: Start chat attempt (inv_abc)
    U->>V: POST /assistant/alice/stop ("inv_abc")
    V->>V: Verify caller owns alice & inv_abc
    V->>R: ctx.cancel("inv_abc")
    R->>A: Deliver CANCEL signal (handle 1)
    A->>A: Adapter aborts framework & cleans up
    A-->>R: Invocation ends with CancelledError (409)
```

Notice why `stop` **must be a view** (or a call to the Restate Admin API `DELETE /invocations/<id>`), never an exclusive handler: an exclusive `stop` handler on `assistant/alice` would queue behind the very `chat` invocation it is trying to cancel!

### Authorization rule for `ctx.cancel`

`ctx.cancel(id)` accepts any valid Restate invocation ID — Restate does not automatically check that `id` belongs to `ctx.key`. Never pass an unvalidated client-supplied `invocationId` straight into `ctx.cancel(id)`! Either:

- Have your trusted backend map `{ userId, conversationKey, turnId } → invocationId` in its own database and issue the cancellation directly, **or**
- Verify inside the `stop` view that `id` belongs to `ctx.key` (for instance, against an authorized turn record).

## What each adapter does when cancellation arrives

All three adapters run `ask(...)` inside a `ctx.stoppable` scope, so live cancellation immediately aborts the scope's `AbortSignal` with `CancelledError`. What happens next depends on the adapter:

| Adapter       | Live cancellation (attempt running)                                                                                                                                         | Suspended / between-attempts cancellation (starts with cancellation owed)                                                                                                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **pi**        | Calls `root.abort(context)` and closes the Harness (raced against `attemptCompletedSignal`), storing pi's abort mark so the next prompt starts fresh.                       | `ask` enters `ctx.stoppable`, receives `CancelledError` immediately, opens Harness, calls `root.abort(context)`, and ends cancelled.                                                                                                                                       |
| **LangGraph** | Aborts `config.signal`; LangGraph rejects the graph immediately and `ask` ends with `CancelledError`. Open tool calls are left for `answersToOpenCalls()` on the next turn. | `ask` enters `ctx.stoppable`, sees `signal.aborted`, throws `CancelledError` immediately without invoking the graph.                                                                                                                                                       |
| **OpenCode**  | Waits for any in-flight DB commit, calls `session.interrupt(ses_main)` + `session.wait`, then closes host (raced against `attemptCompletedSignal`).                         | If DB has no tables yet, throws immediately without booting. Otherwise runs `interruptClaimed()`: cancels the inbox item and atomically publishes `Tool.Failed('aborted')` + `Step.Failed('aborted')` + `Execution.Interrupted('user')` while releasing the session claim! |

## Critical trap: do not put a DB write before `ask` in pi or OpenCode

Suppose you want a `turns` table in `ctx.db` so a `stop` view can verify active invocation IDs:

```ts
// CAREFUL! Subtle trap if the turn suspends and is then cancelled:
chat: async (ctx, message: string) => {
  // Trap: if inv_abc was suspended and cancelled, Attempt 2 starts with cancellation OWED.
  // This INSERT consumes the owed cancellation BEFORE ask() ever runs!
  await ctx.db.execute('INSERT OR IGNORE INTO turns (id, prompt) VALUES (?, ?)', [ctx.request.id, message]);
  const answer = await ask(ctx, options, message);
  await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.request.id]);
  return answer;
};
```

Trace what happens if `inv_abc` **suspends** (say, on a workflow approval) and the user clicks Stop:

1. Restate wakes `inv_abc` on Attempt 2 with cancellation **owed** (Rule `S-21`).
2. Line 1 runs `ctx.db.execute('INSERT OR IGNORE ...')`.
3. Per Rule `S-19`, the very first `ctx.db` call consumes the owed cancellation and throws `CancelledError` immediately — **`ask()` never gets called!**
4. Because `ask()` never ran:
   - In **pi**, `root.abort()` was never written — so the **next** chat message will unexpectedly resume and finish the cancelled turn (even re-running `replay: 'safe'` tools)!
   - In **OpenCode**, `interruptClaimed()` never released the session claim — so the **next** chat message will sweep and resume the cancelled turn under the new invocation!

**How to avoid this cleanly:**

- Keep `ask(...)` as the **very first operation** in your `chat` handler whenever pi or OpenCode turns can suspend and be cancelled. Track the `{ key, invocationId }` mapping in your caller/backend when `/chat/send` returns the invocation ID rather than writing a pre-`ask` row inside `chat`.
- If you _must_ record a pre-`ask` row inside `chat` (for example, in a single-service demo without a separate backend), understand that cancelling a suspended turn behaves like an administrative kill for pi and OpenCode.

## Cancellation vs. administrative kill

- **Cancellation (`ctx.cancel` / `DELETE /invocations/<id>`)** is cooperative: Restate delivers the `CANCEL` signal so the adapter can abort HTTP/WebSocket streams, cancel in-flight tool RPCs of the current attempt, and record clean stop markers (`root.abort` / `interruptClaimed`) before ending with HTTP `409`.
- **Kill (`restate invocations kill <id>`)** terminates the invocation immediately with **zero** application cleanup. Use kill only as an emergency escape hatch (for example, an unrecoverable infinite loop), and remember that in pi and OpenCode the next prompt on that key will resume the killed run (see the [abandoned work matrix](turns.md#what-happens-when-a-new-invocation-hits-unfinished-work)).

Always observe the invocation's **final outcome** (via attach or status check) before telling the user a turn was cancelled: a cancellation request can race with a turn that was already committing its final answer or side effect!

Next, let's look at how each framework manages long-running conversation history, compaction, and context windows in [History and context](history.md).

[Cancellation semantics](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/cancellation.md) · [Turn stop guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/turns.md#how-a-turn-ends) · [Stop example](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/turns-stop.ts) · [Stop tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/test/stop.test.ts)
