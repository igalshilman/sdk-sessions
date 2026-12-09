# Invocation storage and signals

A session object's SQLite database (`ctx.db`) belongs to the **key** — it lives forever across every invocation targeting that key. Sometimes, however, you need state or wake-up events scoped strictly to **one invocation** while it runs across retries and suspensions. That is what `ctx.invocation` provides.

`ctx.invocation` is available on exclusive handlers (`SessionContext`), not on views (`ViewContext`).

## Key database vs. invocation storage

| Feature        | Key database (`ctx.db`)                          | Invocation storage (`ctx.invocation.storage`)                                            |
| -------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| **Lifetime**   | Persists across all invocations of the key       | Created with this invocation; **dropped when this invocation ends**                      |
| **Isolation**  | Shared by every handler/view on the same key     | Private to this `ctx.request.id` (even another invocation on the same key cannot see it) |
| **Data model** | Full relational SQLite tables (up to 10 GiB)     | Flat key-value map of small JSON values                                                  |
| **Encoding**   | SQLite types (`TEXT`, `INTEGER`, `REAL`, `BLOB`) | Always JSON (ignores custom handler `serde`)                                             |
| **Atomicity**  | `ctx.db.transaction` + `tx.send` are atomic      | Separate protocol actions — **not atomic with `ctx.db` commits**                         |

```ts
// Read a small cursor or scratchpad private to this invocation
const step = (await ctx.invocation.storage.get<number>('step')) ?? 0;

// Write or delete (void return; pipelined to Restate)
ctx.invocation.storage.set('step', step + 1);
ctx.invocation.storage.clear('temporary_token');

// List all keys stored on this invocation
const keys = await ctx.invocation.storage.keys();
```

Use `ctx.invocation.storage` for lightweight per-invocation bookmarks (such as a signal read index or multi-phase progress counter) that should automatically vanish once the invocation completes. Never store durable domain records there.

## Receiving named signals with `readAt(index)`

Any exclusive handler can wait for external events sent directly to its invocation ID using named, **indexed** signals:

```ts
interface Vote {
  voterId: string;
  choice: 'yes' | 'no';
}

const votes = ctx.invocation.signal<Vote>('vote');
const vote0 = await ctx.suspendable(() => votes.readAt(0));
```

Look closely at how `readAt(index)` behaves (Rule `S-42`):

- **Zero-based, non-consuming reads:** Each signal name (`'vote'`, `'approval'`, `'chunk'`) is an append-only indexed log per invocation (`0, 1, 2, ...`, valid up to `0xffffffff`; invalid indices reject immediately with `TerminalError` 400). Reading index `0` twice — in the same attempt or across retries — returns the exact same payload. Reading never pops or deletes the signal.
- **Suspends naturally:** `readAt(index)` is a real Restate wait. If the signal has not arrived yet and `Stop.alive === 0` (either outside keep-alive scopes or inside `ctx.suspendable`), Restate suspends the invocation without holding a Node process. As soon as a sender resolves that signal, Restate wakes the invocation with a fresh attempt.
- **Supports rejection:** If the sender called `.reject(reason)` instead of `.resolve(payload)`, `readAt(index)` rejects with a `TerminalError`.
- **Reacts to cancellation:** Under default cancellation, a waiting `readAt` rejects with `CancelledError`.

## Sending signals from another handler or the Admin API

Another session object handler sends a signal to a known `invocationId` via the callable form `ctx.invocation(targetId).signal(name)`:

```ts
// Inside a separate `voter` handler (not on the waiting key's exclusive queue!)
castVote: async (ctx, input: { pollInvocationId: string; choice: 'yes' | 'no' }) => {
  await ctx.invocation(input.pollInvocationId).signal<Vote>('vote').resolve({ voterId: ctx.key, choice: input.choice });
};

// Or reject the signal with a reason or TerminalError:
abortPoll: async (ctx, pollInvocationId: string) => {
  await ctx
    .invocation(pollInvocationId)
    .signal('vote')
    .reject(new restate.TerminalError('Poll cancelled by moderator', { errorCode: 410 }));
};
```

External systems outside Restate can also send a signal directly via the Restate Admin API:

```sh
curl -sS -X POST "http://localhost:9070/invocations/${INVOCATION_ID}/signals/vote" \
  -H 'content-type: application/json' \
  --json '{"voterId":"bob","choice":"yes"}'
```

### Important sender semantics (Rule `S-43`)

1. **`await` waits for Restate to apply the send.** When `.resolve()` resolves, Restate has accepted the signal. The target invocation may already have finished — sending to a completed invocation is harmless.
2. **Not atomic with SQL transactions.** Even if you call `ctx.invocation(id).signal(...).resolve(...)` inside a `ctx.db.transaction` callback, it fires **immediately** and will **not** roll back if the transaction aborts.
3. **Not blocked by sender cancellation.** An owed cancellation on the sender does not abort a signal send (Rule `S-20`).
4. **Repeats on sender retry.** Because explicit recovery re-runs from line 1, if the sender crashes _after_ resolving the signal and before returning, Attempt 2 of the sender will append a **second** signal at the next index! Always deduplicate signals on the receiver side by logical event ID.

```mermaid
sequenceDiagram
    participant P as Poll Handler (inv_poll)
    participant R as Restate Server
    participant V as Voter Handler (separate key)

    P->>R: signal('vote').readAt(0) inside ctx.suspendable()
    Note over P,R: inv_poll suspends (releases Node process)
    V->>R: ctx.invocation(inv_poll).signal('vote').resolve(vote)
    R-->>V: Applied (stored at index 0)
    R->>P: Wake inv_poll (Attempt 2 starts from line 1)
    P->>R: Read cursor 0 from SQL, then signal('vote').readAt(0)
    R-->>P: Immediate payload for index 0
    P->>P: Deduplicate voterId + commit vote + advance cursor in SQL
```

## Pattern: coupling the signal cursor with SQL

Because `ctx.invocation.storage.set` and `ctx.db.transaction` are separate actions, a crash between them can cause a retry to re-read an already-processed signal index. Make the loop completely crash-proof by storing the **cursor and deduplication receipt together in SQL** (or keeping the cursor in invocation storage while deduplicating by event ID in SQL):

```ts
collectVotes: async (ctx, targetCount: number) => {
  const votes = ctx.invocation.signal<Vote>('vote');

  while (true) {
    const state = await ctx.db.get<{ next_idx: number; tally: number }>(
      `SELECT
         coalesce((SELECT cursor FROM poll_cursors WHERE invocation_id = ?), 0) AS next_idx,
         (SELECT count(*) FROM votes WHERE invocation_id = ?) AS tally`,
      [ctx.request.id, ctx.request.id],
    );
    const nextIdx = state?.next_idx ?? 0;
    const tally = state?.tally ?? 0;
    if (tally >= targetCount) return tally;

    const vote = await ctx.suspendable(() => votes.readAt(nextIdx));

    // Commit vote deduplication AND cursor advance atomically
    await ctx.db.transaction(async (tx) => {
      await tx.execute('INSERT OR IGNORE INTO votes (invocation_id, voter_id, choice) VALUES (?, ?, ?)', [
        ctx.request.id,
        vote.voterId,
        vote.choice,
      ]);
      await tx.execute(
        `INSERT INTO poll_cursors (invocation_id, cursor) VALUES (?, ?)
         ON CONFLICT(invocation_id) DO UPDATE SET cursor = excluded.cursor`,
        [ctx.request.id, nextIdx + 1],
      );
    });
  }
};
```

Walk through any failure:

- **Sender retries and sends Bob's vote twice** (at indices 0 and 1): `INSERT OR IGNORE` on `(invocation_id, voter_id)` ignores the duplicate while advancing the cursor past index 1 so the loop never stalls.
- **Receiver crashes right after `readAt(0)` before the transaction commits**: Attempt 2 reads `next_idx = 0`, fetches the same stored signal at index 0 immediately, and commits cleanly.
- **Receiver crashes right after the transaction commits**: Attempt 2 reads `next_idx = 1` and moves straight to the next signal.

## Watch the key queue: never signal through the waiting key's own handler

Remember that a suspended invocation **still holds its key's exclusive lock**. If `poll/q1/collectVotes` is suspended waiting for a signal, sending a request to another exclusive handler `poll/q1/submitVote` will **deadlock** — `submitVote` will sit in `poll/q1`'s queue forever waiting for `collectVotes` to finish!

Always route incoming signals through one of three unlocked paths:

1. **A different service or different key** (like `voter/bob/castVote` calling `ctx.invocation(pollInvocationId).signal('vote').resolve(...)`),
2. **A view on `poll/q1`** that delegates to a stateless service (views cannot call `ctx.invocation` directly, but they _can_ call `ctx.rpc` on a stateless signaling service), or
3. **An authorized backend** posting directly to the Restate Admin API (`POST /invocations/<id>/signals/<name>`).

For human approvals and multi-step workflows that need a durable business identity independent of a single invocation ID, compare this with the **workflow approval pattern** in [Approvals and long waits](../agents/signals.md).

[Signal examples](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/signals.md) · [Storage and signal specification](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#invocation-storage-and-signals) · [Signal e2e tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/e2e/test/invocation.test.ts)
