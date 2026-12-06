# Invocation storage and signals

A handler's `ctx.invocation` holds what belongs to its invocation alone: a key/value storage that every attempt of the
invocation finds, and the signals the invocation received. This page shows how to wait for signals sent to an
invocation and handle each once, keeping the position in that storage.

## Example

`collect` counts the votes sent to its invocation as signals named `vote`, until `voters` have voted:

<!-- from: packages/examples/docs/signals.ts#collect -->

```ts
async function collect(ctx: restate.SessionContext, voters: number) {
  const votes = ctx.invocation.signal<string>('vote');
  // The index of the first vote not counted yet, as an earlier attempt left it.
  for (let i = (await ctx.invocation.storage.get<number>('position')) ?? 0; i < voters; i++) {
    const vote = await votes.readAt(i);
    // Keyed by the vote's index: an attempt that counts it again inserts nothing.
    await ctx.db.execute('INSERT OR IGNORE INTO votes (invocation, idx, choice) VALUES (?, ?, ?)', [
      ctx.request.id,
      i,
      vote,
    ]);
    ctx.invocation.storage.set('position', i + 1);
  }
  return ctx.db.query<{ choice: string; votes: number }>(
    'SELECT choice, count(*) AS votes FROM votes WHERE invocation = ? GROUP BY choice ORDER BY choice',
    [ctx.request.id],
  );
}
```

<!-- from: packages/examples/docs/signals.ts#object -->

```ts
export const poll = restate.sessionObject({
  name: 'poll',
  schema: ['CREATE TABLE votes (invocation TEXT, idx INTEGER, choice TEXT NOT NULL, PRIMARY KEY (invocation, idx))'],
  handlers: { collect },
});
```

A vote is a signal to the invocation, sent through Restate's admin API with the vote as its body:

```sh
curl localhost:8080/poll/lunch/collect/send --json '3'               # answers with the invocation's id, inv_…
curl localhost:9070/invocations/inv_…/signals/vote --json '"pizza"'  # once per vote
curl localhost:8080/restate/invocation/inv_…/attach                  # the count, once three have voted
```

## What happens

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    Note over R: vote 0 arrives before the handler reads it
    A1->>R: read vote 0
    R-->>A1: "pizza", at once
    A1->>R: commit row 0, then store position = 1
    A1->>R: read vote 1
    Note over A1,R: nothing written for the inactivity timeout
    R--xA1: shut down: the invocation suspends on the read
    Note over R: vote 1 arrives and wakes the invocation
    R->>A2: attempt 2 runs collect from its first line
    A2->>R: get position: 1
    A2->>R: read vote 1
    R-->>A2: "sushi", at once
```

- `ctx.invocation.signal(name)` reads the signals of that name the invocation received: one queue per name, in the
  order they arrived, from 0, kept for as long as the invocation runs. `readAt(i)` is the signal at `i`, for every
  attempt that asks, as often as it asks: reading consumes nothing.
- `readAt(i)` waits for that signal, and is answered at once if it has arrived. It is a wait on Restate, as a call is:
  an attempt that waits past the inactivity timeout outside `ctx.working` and `ctx.stoppable` is shut down, the
  invocation suspends, and the signal starts the next attempt from the handler's first line
  ([long work](long-work.md#what-suspends)). A cancellation rejects it with a `CancelledError`
  ([cancellation](cancellation.md)).
- The receiver keeps no position, and there is no listing of the signals received so far: an attempt cannot learn how
  many have arrived without a read that waits. A handler that handles each signal once keeps its own position, as
  `collect` keeps `position` in `ctx.invocation.storage`.
- Storing the position and committing the row are two writes. An attempt that ends between them (a crash, a SIGTERM)
  leaves the row without the position, and the next attempt handles that signal again: `collect` keys its row by the
  signal's index, so the second insert does nothing. Work that is a database write can keep its position in a table
  of its own instead, in the same transaction: then the two are one commit.
- A payload is read as JSON, whatever the handler's `serde` option. A signal that carries nothing reads as
  `undefined`; one that carries a failure rejects `readAt` with its `TerminalError`.

## The storage

- `get(key)` answers `null` for a key never set or cleared, and `keys()` lists the keys that have a value.
  `set(key, value)` and `clear(key)` return nothing, and Restate applies them in the order the attempt made its
  actions. Values are read and written as JSON, whatever the handler's `serde` option.
- Every attempt of the invocation finds it. Another invocation, of the same key or not, does not, and it ends with the
  invocation. It is not part of the key's database.
- A view has no `ctx.invocation`. On an attempt not served by Restate (a test's host, see [testing](testing.md)), its
  calls throw a `TerminalError`.

## Exactly

- [S-41](../semantics.md#invocation-storage-and-signals): the storage, and the two writes.
- [S-42](../semantics.md#invocation-storage-and-signals): a signal read, its payload, and how a cancellation and a
  shutdown take it.
- [S-18](../semantics.md#cancellation), [S-19](../semantics.md#cancellation): a read under a cancellation.
- [S-25](../semantics.md#suspension), [S-28](../semantics.md#suspension): suspension, and the attempt that resumes.
- [A-50](../semantics.md#restate), [A-51](../semantics.md#restate): what Restate keeps of an invocation's storage and
  signals.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-41 and S-42 rows.
