# pi's batched commits, and the sessions helpers only they used

> **A design record, not documentation.** This describes code that is no longer in this tree. A path written
> `<hash>:<path>` is at that commit (`git show <hash>:<path>`). Read [ground.md](ground.md) first: it says what the
> protocol under this code became.

## What it was and what it was for

pi-durable stores its state through a SQL facade, and each pi commit was one transaction of `ctx.db`, one commit to
Restate, one acknowledged round trip. A step of a pi turn makes several (the preparation, the request, the reply, the
tool's start, its result): a turn of four model requests and three tool calls made 30 commits. The option
`commits: 'effects'` held one session transaction open while pi ran a prompt and no effect (a model request, a tool
call) was in flight, and ran each pi commit as a savepoint in it. The same turn made 10 commits (the turn opening,
each effect's start, the answer, the turn closing), 13 in a followed `chat` turn of the agents layer, which added one
write at the end of each round: about a third of the commits remained (commit `5822c74e`; its README section "One write
for each effect", `6bee9fec:packages/agents/src/pi/README.md`).

It existed twice, with the same design:

- **In the agents layer** (`@restatedev/agents/pi`): `pi.agent({ ..., commits: 'effects' })`, opt-in, the default
  `'each'`; the layer drove the batch itself (armed it for a prompt, flushed it before a publish, a Restate call, send
  or wait, and at the end of each round of tools).
- **In `@restatedev/ai/pi`**: `new SqlKvDatabase(ctx.db, { commits: 'effects', failed })`, passed to
  `openSqlKvStorage(ctx.db, database)`, with `keptModels(ctx, models, effects)` making each model request an effect,
  and the exported types `Commits`, `SqlKvOptions`, `Effects`. `withPi` never batched: a handler that wanted it opened
  pi's Harness with these pieces and drove the batch (armed it during the run, started an effect around each tool,
  flushed at the end) (`79e72468:packages/ai/README.md`, the pieces under "pi").

## Where the last working code is

| What                      | Last commit with it     | Paths there                                                                                                                                                                                                                                                                                  | Removed in                                                   |
| ------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| the layer's batch         | `a333cc1b` (2026-12-04) | `a333cc1b:packages/agents/src/pi/storage.ts`, `a333cc1b:packages/agents/src/pi/commits.ts`, `a333cc1b:packages/agents/src/pi/keepalive.ts`, `a333cc1b:packages/agents/src/pi/index.ts`, `a333cc1b:packages/agents/src/calls.ts` (`holding`), `a333cc1b:packages/agents/src/pi/README.md`     | `ec8ab42d` (2026-12-05); on `main` it is still at `c7bc08f3` |
| the layer's batch's tests | `a333cc1b`              | `a333cc1b:packages/agents/test/pi-batch.test.ts` (the adapter's batch, its sends, its savepoints, a turn in either mode, cancellation and the attempt's end with a batch open), `a333cc1b:packages/agents/test/commits-default.ts` (`PI_COMMITS=effects` makes the mode the suites' default) | `ec8ab42d`                                                   |
| CI's second run           | `a333cc1b`              | `a333cc1b:.github/workflows/checks.yml`: the agents' tests, and the e2e `steering` and `crash` suites, again with `PI_COMMITS: effects`                                                                                                                                                      | `ec8ab42d`                                                   |
| `@restatedev/ai`'s batch  | `79e72468` (2026-12-05) | `79e72468:packages/ai/src/pi/storage.ts` (`SqlKvDatabase`), `79e72468:packages/ai/src/pi/keepalive.ts` (`Effects`), `79e72468:packages/ai/src/pi/index.ts`, `79e72468:packages/ai/README.md`, `79e72468:docs/ai/pi.md`                                                                       | `309f9065` (2026-12-05)                                      |
| its test                  | `79e72468`              | `79e72468:packages/ai/test/pi.test.ts`: "batches pi's commits between effects natively (`commits: 'effects'`), with fewer writes"                                                                                                                                                            | `309f9065`                                                   |

`git show ec8ab42d` and `git show 309f9065` are the removals, read backwards.

## How it worked

From `79e72468:packages/ai/src/pi/storage.ts` (the layer's `a333cc1b:packages/agents/src/pi/storage.ts` is the
same design):

- **The batch.** While `armed` and no effect is in flight (`effectStarted()` counts them), the first write opens a
  session transaction whose body waits on a promise (`#opened`); every pi transaction is then a savepoint in it
  (`SAVEPOINT restate_pi` ... `RELEASE restate_pi`), so a pi commit that throws rolls back to its savepoint and undoes
  only itself (`#savepoint`). Reads go to the open batch, so pi sees what it wrote.
- **When it is written** (`flush`, `#closeBatch`): as an effect starts (a tool's write is waited for; a model
  stream's is started and not waited for, since a request has no effect that must not repeat), when the prompt ends,
  at close, and when another `ctx.db` call queues behind it: `tx.queued` settles, the body returns, the waiting call
  runs after one commit and sees it. The layer also wrote it before a publish, a Restate call, send or wait (the
  holders of `a333cc1b:packages/agents/src/calls.ts`) and at the end of each round of tools, so the publish that tells
  of a steered message comes before pi places it.
- **One crossing per statement.** The `SAVEPOINT` is deferred (`deferSql`) to run in the same addon call as the
  commit's first statement, the `RELEASE` deferred to the next call, and a savepoint still queued when its commit ran
  no statement is taken back (`undeferSql`) with no release at all.
- **A failed batch is a lost acknowledgement.** Once a write in it was reported to pi as done (`acknowledged`), a
  batch that fails to commit lost commits pi believes stored: the adapter calls `failed(error)` once and every later
  call rejects with that error, so the attempt fails and the retry starts from the state before the batch. A batch
  that could not open loses nothing and fails only the call that asked.
- **No `ctx.db` from inside a pi commit.** pi's callbacks run in the batch body's async context
  (`AsyncLocalStorage.snapshot()`), where the session refuses a `ctx.db` call at once instead of letting it wait
  behind the transaction it is inside, which would deadlock (the deadlock that S-37 in section 7 of
  `docs/semantics.md` still lists for work started before a transaction).
- **Never written after the attempt ended**: a batch left by a run abandoned at the end is dropped, and `close()`
  does not replace the attempt's own error.

## What it stood on in `packages/sessions`

| Hook                                                                       | At `3cc91b8f`                                                                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| a transaction held open by its body, with savepoints inside it             | still true: a body may await anything, and SQLite savepoints work inside `tx`               |
| `Transaction.queued`, settling when another `ctx.db` call queues behind it | last present at `3cc91b8f`, used by nothing there (below)                                   |
| `deferSql` / `undeferSql`                                                  | last present at `3cc91b8f`, used by nothing there (below)                                   |
| the addon's `queryColumnsAfter`                                            | remains in the addon (`packages/sessions/native/src/node.rs`), with no caller in TypeScript |
| a `ctx.db` call from inside a transaction body refused, not deadlocked     | present (`3cc91b8f:packages/sessions/src/session.ts`); the body's async context decides     |
| `tx.send` made only by the real commit                                     | present, and stronger: the sends ride the commit's atomic group (S-31)                      |

## The ground moved

- **Not new: heartbeats only inside scopes.** An attempt has written nothing of its own accord while no scope is open
  since `ce2ac113`, which came before the mode (`5822c74e`); on this branch that is S-10, and Restate shuts down an
  attempt silent for its inactivity timeout (A-4). An open batch is neither a scope nor a waiting database call, so
  holding a transaction open does not keep the attempt alive. The stall below was there from the start; it was found
  later.
- **`ctx.suspendable`.** A tool's call in `ctx.suspendable` lets the invocation suspend; a suspension ends the attempt,
  and whatever the batch held is lost with it.
- **A commit is one atomic group with its sends** (S-31). A pi commit's `tx.send` inside a savepoint that rolls back is
  still in the group: the batch must drop itself whole when a savepoint that sent fails, as the layer's did
  (`5822c74e`: "the batch is dropped, its transaction rolled back with its sends").
- **An owed cancellation** fails the next `ctx.db` call (S-19), the batch's commit included only if it has not begun;
  a transaction already begun commits (S-20).

## Why it was removed

pi-durable stores a model request's retry as a commit: the task becomes `sleeping`, with a checkpoint of phase
`retry` and the deadline `until`, and pi then waits out its backoff in a timer. That wait is not an effect and runs
outside any scope (`keptModels` opens a scope per request, not around pi's sleep). With `commits: 'effects'` the
retry's commit went into the open batch and stayed there, since no effect started and nothing queued behind it. The
attempt was silent, Restate closed it at its inactivity timeout, the batch was never written, and the next attempt
found the state from before the failed request: it made the request again, met the same failure, and started the same
backoff from its beginning. A session whose inactivity timeout was at or below the backoff never recovered.

With each pi commit one transaction, the retry and its deadline are stored before the wait, and the next attempt waits
only what is left of it. `3cc91b8f:packages/ai/test/pi-commits.test.ts` pins that: "is stored before the wait, with
its deadline, and a turn cut during it ends, and the next one answers" (cancelled and ended), and "waits in the next
attempt only what is left of the wait". No test in the tree reproduces the failure with the batch; the mechanism above
is read from the code at `79e72468` and `a333cc1b`.

## What was learned the hard way

- **Nothing pi relies on for recovery may sit unwritten across a wait outside a scope.** The batch was safe while
  every wait was an effect; pi's own retry sleep is not one, and neither is a wait in `ctx.suspendable`.
- **A crash loses what pi committed between one effect's result and the next effect's start**, and the retry does it
  again. For a tool that is not replayable (pi tells the model it was interrupted) that window is wider than with a
  commit each; this is why the mode stayed opt-in (`5822c74e`).
- **A savepoint does not undo a send.** A pi commit that sent and then failed cannot be undone alone: the batch is
  dropped, and if any commit in it was reported done, the attempt fails (`a333cc1b:packages/agents/test/pi-batch.test.ts`,
  "the sends of a pi commit in a batch").
- **A commit that pi was told is done and that then fails is a loss**, not an error to retry quietly: fail the
  attempt, and every later call (`failed`).
- **`tx.queued` is what keeps the batch from stalling the handler**: a `ctx.db` call of the handler's own would
  otherwise wait for the whole prompt.

## Known problems at the time of removal

The stall above, with no test of the batched mode reproducing it. Nothing else is recorded as failing: the batch's
tests at `a333cc1b` and `79e72468` were in the suites CI ran.

## What a correct version would have to guarantee

- No pi commit that recovery depends on (a retry's deadline, a task's state) stays unwritten while the attempt can go
  silent: flush the batch whenever the keep-alive count may fall to 0 (no scope open, no database call waiting), or
  keep a scope open while a batch is unwritten, which defeats suspension and needs heartbeats for the whole wait.
- Flush before every `ctx.suspendable`, every Restate call or send, every wait on a signal, and the handler's end.
- A batch is never written after its attempt ended, and its failure after an acknowledged commit fails the attempt.
- A test on the real server that makes a model request fail with a backoff longer than the inactivity timeout and
  checks the next attempt waits only what is left (the present test does this without a server, on `sqlAttempt`).

## A checklist to bring it back

1. Re-add the TypeScript side of the sessions helpers (below) from `3cc91b8f`, with their tests in
   `packages/sessions/test/database.test.ts` and `transaction.test.ts`. The addon's half, `queryColumnsAfter`, never
   left `packages/sessions/native/src/node.rs`.
2. Restore `SqlKvDatabase`'s batch from `79e72468:packages/ai/src/pi/storage.ts` and `Effects` from
   `79e72468:packages/ai/src/pi/keepalive.ts`; re-export `Commits`, `SqlKvOptions`, `Effects` from
   `packages/agents/src/pi/index.ts`.
3. Add the flush that the guarantee above asks for, and the server test for it beside
   `packages/agents/test/pi-commits.test.ts`.
4. Bring back the batch's unit tests from `a333cc1b:packages/agents/test/pi-batch.test.ts`, adapted from the layer's
   `chat` to `withPi`'s pieces, and a second CI run of the pi suites and the `turns` and `crash` scripts with the mode
   on (the `PI_COMMITS` switch of `a333cc1b:packages/agents/test/commits-default.ts`).
5. `docs/semantics.md` has no rule of the batch: write ones for it (what a batch holds across a wait, when it is
   written, what its failure does), appended with new ids, and their rows in section 8.
6. Document it in `docs/agents/pi.md` and `packages/agents/README.md` (the text removed by `309f9065`).

## The sessions helpers only the batch used

The TypeScript side (`deferSql`, `undeferSql`, `ConnectionTransaction.defer` and `undefer` with the transaction's
queue of deferred statements, and `Transaction.queued`) is last present at `3cc91b8f`, used by nothing there. The
addon's `queryColumnsAfter` (`query_columns_after` in `packages/sessions/native/src/node.rs`) was not removed: it
remains in the addon with no caller in TypeScript, and so does the VM binding. All were added by `5822c74e`.

| Helper                                                     | What it did                                                                                                                                                                                                                                                                               | Where it lived at `3cc91b8f`                                                                                                                                                                           | Its tests at `3cc91b8f`                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Transaction.queued` (public)                              | A promise on a transaction body's `tx` that settles (never rejects) once another `ctx.db` call queues behind the open transaction; a call made before it began, or from its body (refused), does not settle it. A body that returns on it commits, and the waiting call sees that commit. | the type in `3cc91b8f:packages/sessions/src/session.ts` (`Transaction`, `forBody`); the gate in `3cc91b8f:packages/sessions/src/database.ts` (`Gate`, `Connection.tail`, fired by `Connection.serial`) | `3cc91b8f:packages/sessions/test/database.test.ts` ("a transaction learns that a call queued behind it", "a transaction ignoring what queued behind it changes nothing, ..."); `3cc91b8f:packages/sessions/test/transaction.test.ts` ("commits when its body returns on `queued`, ..."); `3cc91b8f:packages/sessions/test/errors.test.ts` |
| `deferSql(tx, sql)` (from `@restatedev/sessions/internal`) | Queue one statement, without parameters, to run just before the transaction's next call, in the same addon call; false if the transaction cannot defer (then run it with `tx.execute`). Statements no call took run before the commit, and their failure rolls the transaction back.      | `3cc91b8f:packages/sessions/src/session.ts` (`deferSql`, the `DEFERRED` link from a body's `tx` to its connection transaction), exported by `3cc91b8f:packages/sessions/src/internal.ts`               | `3cc91b8f:packages/sessions/test/database.test.ts`, the tests from "SQL deferred in a transaction runs with its next call, in one crossing, in the order of the calls" to "a savepoint deferred with its statement, rolled back to, and released with the next: the commit ends the rest"                                                 |
| `undeferSql(tx, sql)`                                      | Take back the last such statement no call has taken yet; returns whether it did.                                                                                                                                                                                                          | as `deferSql`                                                                                                                                                                                          | "undefer takes back SQL no call has taken, and only that"                                                                                                                                                                                                                                                                                 |
| `ConnectionTransaction.defer` / `undefer`                  | The same on the connection's transaction: `OpenTransaction.queryColumnsNow` takes the deferred statements when a call is made (not when it runs), checks the call's parameters first so a refused call takes none, and `drain` runs what is left before the commit.                       | `3cc91b8f:packages/sessions/src/database.ts` (`ConnectionTransaction`, `OpenTransaction`)                                                                                                              | as `deferSql`                                                                                                                                                                                                                                                                                                                             |
| the addon's `queryColumnsAfter(before, sql, params)`       | Run the statements of `before`, each as a call of its own would, then `sql`, in one call into the addon; a statement that fails ends the call with its error and the rest do not run. It spares the crossings of the addon and the threads' hand-offs.                                    | `3cc91b8f:packages/sessions/native/src/node.rs` (`query_columns_after`); typed in `3cc91b8f:packages/sessions/src/database.ts` (`NativeSession`)                                                       | `3cc91b8f:packages/sessions/test/database.test.ts` (the addon's calls, recorded by entry)                                                                                                                                                                                                                                                 |

The user-facing text about them at `3cc91b8f`: `packages/sessions/README.md`, the paragraph on `tx.queued` under the
database's transactions and the list of `@restatedev/sessions/internal`.

They stood on the addon's session (`NativeSession` in `database.ts`) and on the connection's queue, which runs a
session's calls one at a time in the order they are made (`Connection.serial`). Nothing moved under them: they work
on this protocol, and simply have no user. What was learned in writing them: deferred statements are taken when a call
is made, not when it runs, so a call made before the deferral runs before it; a call's parameters are checked before
it takes them, so a call the addon refuses up front takes none and they wait for the next; a statement deferred and
never taken runs before the commit, and its failure rolls the transaction back. No problem was recorded against them.
To bring them back, restore the TypeScript functions and the tests listed above from `3cc91b8f`, call the addon's
`queryColumnsAfter` from `OpenTransaction.queryColumnsNow` again, and restore the README's paragraph on `tx.queued`.
