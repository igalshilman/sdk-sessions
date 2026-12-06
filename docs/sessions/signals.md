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
  for (let i = (await ctx.invocation.storage.get<number>('next')) ?? 0; i < voters; i++) {
    const vote = await votes.next(i);
    // Keyed by the vote's index: an attempt that counts it again inserts nothing.
    await ctx.db.execute('INSERT OR IGNORE INTO votes (invocation, idx, choice) VALUES (?, ?, ?)', [
      ctx.request.id,
      i,
      vote,
    ]);
    ctx.invocation.storage.set('next', i + 1);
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
    A1->>R: commit row 0, then store next = 1
    A1->>R: read vote 1
    Note over A1,R: nothing written for the inactivity timeout
    R--xA1: shut down: the invocation suspends on the read
    Note over R: vote 1 arrives and wakes the invocation
    R->>A2: attempt 2 runs collect from its first line
    A2->>R: get next: 1
    A2->>R: read vote 1
    R-->>A2: "sushi", at once
```

- `ctx.invocation.signal(name)` reads the signals of that name the invocation received: one queue per name, in the
  order they arrived, from 0. Reading never consumes a signal: `next(i)` is the signal at `i`, for every attempt that
  asks, as often as it asks.
- A signal sent before the handler reads it waits for it: the invocation keeps its signals for as long as it runs.
- `next(i)` waits until the signal at `i` has arrived, and is answered at once if it has. It is a wait on Restate, as a
  call is: outside `ctx.working` and `ctx.stoppable`, an attempt that waits longer than the inactivity timeout is shut
  down and the invocation suspends. The signal wakes it, and the next attempt runs the handler from its first line
  ([long work](long-work.md#what-suspends)).
- The receiver keeps no position. A handler that handles each signal once keeps its own, as `collect` keeps `next` in
  `ctx.invocation.storage`: the next attempt starts where the last position it stored says.
- Storing the position and committing the row are two writes. An attempt that ends between them (a crash, a SIGTERM)
  leaves the row without the position, and the next attempt handles that signal again. `collect` keys its row by the
  signal's index, so the second insert does nothing. A handler whose work is a database write can instead keep its
  position in a table of its own, written in the same transaction as the work: then the two are one commit.
- A signal's payload is read with the handler's `serde` option, JSON by default. A signal that carries nothing reads as
  `undefined`. A signal that carries a failure rejects `next` with that `TerminalError`.
- A cancellation rejects a `next` that waits with a `CancelledError`, as it rejects a call's result
  ([cancellation](cancellation.md)).
- A handler sends a signal to another invocation with `sendSignal(ctx, invocationId, name, bytes)` of
  `@restatedev/sessions/internal`, provisional.

## The storage

- `ctx.invocation.storage` has `get(key)`, which answers `null` for a key never set or cleared, `set(key, value)` and
  `clear(key)`. Values are written and read with the handler's `serde` option, JSON by default.
- Every attempt of the invocation finds it, after a retry or a suspension. Another invocation, of the same key or
  not, does not see it, and it ends with the invocation. It is not part of the key's database: a view does not read
  it.
- `set` and `clear` return nothing: Restate applies them in the order the attempt made its actions.
- A view has no `ctx.invocation`. On an attempt not served by Restate (a test's host, see [testing](testing.md)), its
  calls throw a `TerminalError`.
- There is no listing of the signals received so far, and `next` takes its index: an attempt cannot learn how many
  signals of a name have arrived without waiting for the next one.

## Exactly

- [S-41](../semantics.md#invocation-storage-and-signals): the storage, and the two writes.
- [S-42](../semantics.md#invocation-storage-and-signals): a signal read, its payload, and how a cancellation and a
  shutdown take it.
- [S-18](../semantics.md#cancellation), [S-19](../semantics.md#cancellation): a read under a cancellation.
- [S-25](../semantics.md#suspension), [S-28](../semantics.md#suspension): suspension, and the attempt that resumes.
- [A-50](../semantics.md#restate), [A-51](../semantics.md#restate): what Restate keeps of an invocation's storage and
  signals.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-41 and S-42 rows.
