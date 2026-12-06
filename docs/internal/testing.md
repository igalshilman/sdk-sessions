# Testing: the fake runtime, the suites and CI jobs that went, and what no test observes

> **A design record, not documentation.** This describes code that is no longer in this tree. A path written
> `<hash>:<path>` is at that commit (`git show <hash>:<path>`). The rules cited are those of `docs/semantics.md` at
> `3cc91b8f`; section 8 there names the test that observes each.

## The fake runtime

### What it was and what it was for

A stand-in for Restate's side of an attempt, so that unit tests could serve a session handler (`serveSession`) and
put a cancellation, a shutdown or an answer on any frame of an attempt, without a server. It existed in two forms:

- **Written by hand, for the protocol V7/V8.** `packages/sessions/test/wire.ts` wrote and read the service protocol
  (frames, protobuf fields, message types); `vm-support.ts` started the attempt's VM with chosen input and state and
  named the messages Restate sends; `side.ts` played Restate for a whole attempt with those bytes: it held the
  object's state, answered reads, stored writes, acked what asked for it, answered calls, and could cancel the
  invocation or shut the attempt down at a moment the test chose.
- **Over shared-core's fake runtime, for the explicit recovery protocol.** With the protocol change (`cefd1cf3`) the
  addon bound shared-core's `explicit_recovery::fake_runtime` (`FakeRuntime`, behind the cargo feature
  `fake_runtime`, which `pnpm build` turned on); `test/fake.ts` wrapped it, and `side.ts` and `vm-support.ts` were
  rewritten over it. It applied what the attempt sent, answered, decided between restart and suspension, and checked
  everything against the protocol: a violation failed the test.

### Where the last working code is

| What                                           | Last commit, paths                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the hand-written fake, protocol V7/V8          | `3996a708:packages/sessions/test/side.ts`, `3996a708:packages/sessions/test/vm-support.ts`, `3996a708:packages/sessions/test/wire.ts` (the same on `main` at `c7bc08f3`)                                                                                                                                                                                                    |
| the fake over shared-core's, explicit recovery | `08f5c7b1:packages/sessions/test/side.ts`, `08f5c7b1:packages/sessions/test/vm-support.ts`, `08f5c7b1:packages/sessions/test/wire.ts`, `08f5c7b1:packages/sessions/test/fake.ts`, `08f5c7b1:packages/sessions/native/src/fake_runtime.rs`, the feature in `08f5c7b1:packages/sessions/native/Cargo.toml` and the build scripts in `08f5c7b1:packages/sessions/package.json` |
| the tests that drove it, explicit recovery     | under `08f5c7b1:packages/sessions/test/`: `handler.test.ts`, `driver.test.ts`, `endpoint.test.ts`, `protocol.test.ts`, `saga.test.ts`, `transaction-cancel.test.ts`, `vm.test.ts` (the binding alone, fed bytes), `vm-tick.test.ts` (how often the addon asks JavaScript to tick)                                                                                           |
| the tests that drove it, V7/V8                 | under `3996a708:packages/sessions/test/`: the same files but `protocol.test.ts`, and `shutdown-cancel.test.ts`, `commit-hook.test.ts`, `semantics.test.ts`, `suspendable.test.ts` and `working-signal.test.ts` (`ctx.suspendable` and the stop signal with heartbeats observed frame by frame)                                                                              |

Removed in `0d7e62c7` (2026-12-04) on the protocol's line; the sessions-and-ai line's went with the merge `8f701bb1`,
which took the protocol line's tests. The commit gives what replaced them, not a reason.

### What it stood on in `packages/sessions`

`serveSession` and the attempt's stream type (`packages/sessions/src/handler.ts`), the binding `Vm`, `AttemptDriver`,
and `HEAD_KEY`, all present at `3cc91b8f`; and for the second form the addon's `FakeRuntime` binding and its cargo
feature, gone with it.

### The ground moved

- `3996a708`'s fake speaks the protocol V7/V8, which nothing serves now: it cannot be restored as it is.
  `08f5c7b1`'s speaks today's protocol and is the one to restore.
- shared-core's fake runtime was bound from a local checkout of shared-core (a `path` dependency at `08f5c7b1`, its
  feature `__fake_runtime`). The revision the addon pins at `3cc91b8f` (`bfa0347` of sdk-shared-core) has no such
  feature, and no branch of restatedev/sdk-shared-core has the name: restoring the binding needs the fake runtime
  added to shared-core first, or the hand-written fake rewritten for the new protocol.
- The suites it fed became real-server tests: `packages/e2e/test` (vitest, testcontainers, the runtime image;
  `protocol.test.ts`, `saga.test.ts`, `transaction-cancel.test.ts`, `endpoint.test.ts`, which also took over
  `identity.ts`, and `semantics.test.ts`), skipped without Docker or the image. Beside them,
  `3cc91b8f:packages/sessions/test/driver.test.ts` drives the driver over a VM of the test's own (it records actions
  and hands back queued notifications), `stop.test.ts` the scopes and the stop signal, and `semantics.test.ts` runs
  on `sqlAttempt`.

### The cases that could not be re-homed

The protocol line's last fake-runtime suites (`08f5c7b1`) compared title by title with their real-server successors
at `3cc91b8f`, for `transaction-cancel.test.ts`, `saga.test.ts`, `protocol.test.ts` and `endpoint.test.ts`.
`handler.test.ts`, `driver.test.ts` and `commit-group.test.ts` (a commit and its sends as one group, `cefd1cf3`) were
not mapped case by case. Where the reason is not the successor's own header, it is inferred from what a server lets a test do.

| Old case (at `08f5c7b1`, under `packages/sessions/test/`)                                                                                                                                                     | Why it has no successor                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transaction-cancel.test.ts` "1: a sweep of the signal over every answer the attempt waits for"                                                                                                               | the successor's header: only cases a test can provoke deterministically against a server are kept (`3cc91b8f:packages/e2e/test/transaction-cancel.test.ts`)                                                                                                                                             |
| `transaction-cancel.test.ts` "4: shut down while the commit's result is outstanding: not CancelledError, and rows and send agree"; "4b: the commit's wait fails with AttemptShutDown, as a call's await does" | the same header; a server cannot be made to shut the attempt down between a commit's group and its result (S-2's clause no test observes)                                                                                                                                                               |
| `saga.test.ts` "d (known limitation): a signal on the commit of `reserved` is carried to the charge call, which is issued, rejects, and is not cancelled"                                                     | inferred: the same window; the successor's "f" is a suspension, not a crash, in the middle of compensating                                                                                                                                                                                              |
| `protocol.test.ts` "a rider rides the commit, its rows and the send in one group"                                                                                                                             | the riders are gone ([ground.md](ground.md#the-library-seams))                                                                                                                                                                                                                                          |
| `endpoint.test.ts` "tells a Restate that takes no manifest v6 that it is too old"                                                                                                                             | inferred: the image takes manifest v6, and no older server is run                                                                                                                                                                                                                                       |
| `vm.test.ts`, `vm-tick.test.ts`                                                                                                                                                                               | inferred: they fed the VM bytes. At `3cc91b8f` no test feeds the binding bytes or counts the ticks the addon asks for; the binding is exercised only through the server tests, and the addon's Rust tests (`3cc91b8f:packages/sessions/native/src/call.rs`) cover how a call into the addon is answered |

`3996a708`'s `suspendable.test.ts` and `working-signal.test.ts` observed the heartbeats frame by frame; at `3cc91b8f`
the unit tests count scopes and pauses (`stop.test.ts`) and the server tests see work kept alive past the inactivity
timeout.

### What was learned the hard way

- A fake can make a rule true for the wrong reason: the agents layer's fake ledger deduplicated transfers by id and
  hid that dead turns were finished under new keys ([lessons.md](lessons.md#dead-turns-finished-is-not-closed)); its
  unit tests' views read the database as it is, not a snapshot, so one bug was visible to the e2e suite alone
  ([lessons.md](lessons.md#pitfalls-of-restate-and-the-session-sdk)).
- The fake over shared-core's runtime also checked the attempt against the protocol, which a hand-written fake does
  not: a violation failed the test even when the assertions passed.

### Known problems at the time of removal

None recorded in code; `0d7e62c7` says what replaced the tests.

### A checklist to bring it back

1. Restore `08f5c7b1:packages/sessions/test/fake.ts`, `08f5c7b1:packages/sessions/test/side.ts`,
   `08f5c7b1:packages/sessions/test/vm-support.ts`, `08f5c7b1:packages/sessions/test/wire.ts`, `08f5c7b1:packages/sessions/native/src/fake_runtime.rs`,
   its module in `packages/sessions/native/src/lib.rs`, the `fake_runtime` feature in `native/Cargo.toml`, and the
   build and lint scripts of `08f5c7b1:packages/sessions/package.json` that turn it on.
2. Get shared-core's fake runtime into the revision the addon pins (it is not in `bfa0347`), and adapt the binding to
   it; or port `3996a708:packages/sessions/test/wire.ts`'s hand-written approach to the new protocol instead.
3. Bring back the cases of the table above and those of the next section as unit tests; keep the real-server tests
   as they are: the fake is for windows a server cannot hold open, not instead of the server.
4. For each clause brought back under test, drop its "Not observed by a test" from `docs/semantics.md` and name the
   test in section 8.

## Rules no test observes

Each rule says it in its own text ("Not observed by a test: ..."). Most were observed by a test on the fake runtime
of the protocol V7/V8 (section 8 of `3996a708:docs/semantics.md`; the rules kept their ids). Those tests observed the
rule on that protocol, so each needs re-deriving for this one.

| Rule | What no test observes at `3cc91b8f`                                                                              | The test that observed it at `3996a708` (under `packages/sessions/test/`)                                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-2  | a commit whose group was not applied is not found                                                                | none: there were no atomic groups                                                                                                                                                                                          |
| S-6  | the "is gone" failure of a view, and the exact count                                                             | `semantics.test.ts` "a view that reads after the handlers checkpointed past its head fails with "is gone", a storage error, retried"                                                                                       |
| S-8  | a database call waiting on Restate counts as keep-alive                                                          | `semantics.test.ts` "the keep-alive count holds a database call that waits on Restate, and not one the session answers at once"                                                                                            |
| S-9  | when each beat is written on a server                                                                            | `driver.test.ts` "beats once the attempt was silent for an interval, though an earlier scope armed the timer, and never twice as long", with Restate's side played by bytes (`vm-support.ts`): not on a server then either |
| S-12 | the close timeout, and the end after a VM failure                                                                | none for either: the row's `driver.test.ts` "a failed attempt writes an error and ends no invocation" is the attempt writing a retryable error (S-33), not a VM failure                                                    |
| S-14 | a call already waiting on Restate as the attempt ends                                                            | `handler.test.ts` "a read the attempt’s end fails in a statement fails with AttemptShutDown"; `transaction-cancel.test.ts` "4b: ..."                                                                                       |
| S-20 | a `ctx.db` call under way as the cancellation arrives                                                            | `handler.test.ts` "a cancellation does not fail a commit already under way: its head is out, and it lands"                                                                                                                 |
| S-21 | an owed cancellation is not delivered once the attempt has ended                                                 | `handler.test.ts` "once the attempt is shut down, a carried cancellation is not delivered: the attempt is over"                                                                                                            |
| S-22 | on a server, a function that failed before the cancellation arrived                                              | `working-signal.test.ts` "but not one that failed before the cancellation arrived, though its stoppable work was still open"                                                                                               |
| S-23 | a call whose id had not arrived when the cancellation came; a call whose result had arrived is not cancelled     | `driver.test.ts` "cancels a call whose invocation id arrives only after the cancellation: the id still settles, the result rejects", and "does not cancel a call that already answered"                                    |
| S-26 | on a server, two `ctx.suspendable` in one scope, a database call inside `fn`, the cancellation of a paused scope | `suspendable.test.ts` "two at once in one scope: the scope counts again only once both have settled", and "stops none of the scopes opened inside it: a call of the database there heartbeats while it waits on Restate"   |
| S-30 | a negative delay counted as 0                                                                                    | `semantics.test.ts` "ctx.send is made at once on every attempt that reaches it, with its key unchanged; a negative delay is not refused (this side)"                                                                       |

Section 7 of `docs/semantics.md` ("Rules this document states inexactly") lists rules whose tests would not notice a
change that makes them false.

## e2e suites and CI jobs

### What they were and what they were for

| Suite                                                       | What it checked                                                                                                                                                                                                                                                          | Last commit, path                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `steering` (`pnpm --filter e2e steering`)                   | the agents layer's steering on a real server: a turn takes a steered message as its round of tools ends, once; a resent request is the same message; an agent taking none answers it as a turn of its own; a turn stopped before its step leaves it                      | `ec8ab42d:packages/e2e/steering.ts` (also `c7bc08f3`)                                                                      |
| `agentlib`                                                  | agentlib agents: a tool waiting for a signal, steering, `messages` and `sync`, approval denied, a stopped turn, refusals, sub-agents across frameworks                                                                                                                   | `ec8ab42d:packages/e2e/agentlib.ts`                                                                                        |
| `tools` (`restate-tools.ts`)                                | the layer's Restate tools (`call`, `signal`, `workflow`) and the companion: waits, kept signals, `stop`, `follow`, `sync`, webhooks; it alone killed the mutant `sync-page-before-revision`                                                                              | `ec8ab42d:packages/e2e/restate-tools.ts`                                                                                   |
| `opencode-db.ts`, `opencode-teller.ts`                      | not suites: an import hook that gave the layer's OpenCode agent in `crash.ts` the scripted teller                                                                                                                                                                        | `ec8ab42d:packages/e2e/opencode-db.ts`, `ec8ab42d:packages/e2e/opencode-teller.ts`                                         |
| `identity`                                                  | a deployment that verifies request signatures: a signed invocation runs, an unsigned one does not                                                                                                                                                                        | `c7bc08f3:packages/e2e/identity.ts`; re-homed in `packages/e2e/test/endpoint.test.ts` by `0d7e62c7`                        |
| the agents' groups of `serve.ts`                            | the processes `crash.ts` started: besides the ledger, shop and bank, one per framework (`agent`, `langgraph`, `claude`, `deepseek`, `opencode`), each agent with its companion; at `3cc91b8f` `serve.ts` serves the session groups alone, and the `serve` script is gone | `ec8ab42d:packages/e2e/serve.ts`                                                                                           |
| the agents arms of `crash`                                  | every framework's agent through random aborts, kills and server restarts, each prompt moving money once                                                                                                                                                                  | `ec8ab42d:packages/e2e/crash.ts` (at `3cc91b8f` `crash.ts` runs the ledger, shop and bank session objects alone, no agent) |
| the LangGraph and OpenCode arms of `turns` and `real-model` | [integrations.md](integrations.md#where-the-last-working-code-is)                                                                                                                                                                                                        | `fd258642:packages/e2e/turns.ts`, `fd258642:packages/e2e/real-model.ts`                                                    |

`steering`, `agentlib`, `tools`, the agents' groups of `serve.ts` and the OpenCode hooks went with the agents layer
(`57886b34`, onto this branch by `8f701bb1`); `identity` with the fake runtime (`0d7e62c7`).

| CI job or step                                                                                  | Last commit, path                                                             | Why it went                                                                     |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `checks`: the agents' tests again, and `steering` and `crash` again, with `PI_COMMITS: effects` | `a333cc1b:.github/workflows/checks.yml`                                       | the batched mode was removed ([batched-commits.md](batched-commits.md))         |
| `checks`: `tools`, `steering`, `agentlib`, `identity`                                           | `ec8ab42d:.github/workflows/checks.yml`                                       | their suites went (above)                                                       |
| `nightly`: `restate-latest`, every server suite on the newest `restate-server` release          | `24afef91:.github/workflows/nightly.yml`                                      | no release serves the explicit recovery protocol (`68f7f978`)                   |
| `nightly`: the server suites on macOS                                                           | `24afef91:.github/workflows/nightly.yml` (the `platforms` matrix)             | the runtime image is Linux only; at `3cc91b8f` they run on arm64 Linux alone    |
| every job: `restate-server` from `@restatedev/restate-server` 1.8.0                             | `c7bc08f3:.github/workflows/checks.yml`, `c7bc08f3:packages/e2e/package.json` | replaced by the binary copied out of the runtime image (`f7bb1270`, `68f7f978`) |

At `3cc91b8f` `checks` runs `test:e2e`, `concurrency`, `versions`, `crash`, `explicit-recovery`, `leak` and `turns`
(pi alone), and `nightly` the soak of `crash`, the `platforms` matrix and `bench`
(`3cc91b8f:.github/workflows/checks.yml`, `3cc91b8f:.github/workflows/nightly.yml`).

### What they stood on

A `restate-server` binary (`RESTATE_SERVER`, else the one `@restatedev/restate-server` installed:
`c7bc08f3:packages/e2e/restate-server.ts`), fixed local ports, the scripted models of the layer's tests
(`@restatedev/agents/test/fakes`), the layer's views and companion, and `@restatedev/sessions/test/faults` for the
aborts of `crash.ts`.

### The ground moved

- The server is the runtime image's binary, started with `RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true`
  (`3cc91b8f:packages/e2e/restate-server.ts`); it needs Linux.
- The closing check of every suite changed (below): what the layer's suites asserted at their end does not exist on
  this protocol.
- `@restatedev/agents/test/fakes` is gone with the layer; a restored suite brings its fakes back from `ec8ab42d`.

### The closing checks

Every e2e suite ends with a check of what Restate recorded. It changed three times:

| At                                                      | What each suite asked at its end                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `c7bc08f3:packages/e2e/suspensions.ts` (and `6bee9fec`) | whether an invocation was suspended on its cancel signal (signal 1) and nothing else, which only a cancellation resumes (`assertNoneSuspendedOnCancellationAlone`): the guard of the agents layer's "a turn is not suspended on its own cancellation" (seam 3)                       |
| `fd258642:packages/e2e/suspensions.ts`                  | the attempt record of the explicit recovery protocol (`AttemptEnded` / `AttemptStarted` events): what woke each suspension, and that none was left suspended                                                                                                                         |
| `cfdb82e0`, then `3cc91b8f:packages/e2e/suspensions.ts` | no assertion on suspensions (an attempt names nothing it waits for, so there is no suspension on the cancel signal alone to look for); instead, whether an invocation of one of the suite's session objects is left suspended or unfinished (`assertSessionObjectsDone`, `e76b8b79`) |

### What was learned the hard way

- One mutant (`sync-page-before-revision`) was killed by the `tools` suite alone: a view's snapshot is something only
  a real server shows ([lessons.md](lessons.md#what-the-crash-and-steering-suites-caught), which also lists what the
  crash and steering suites caught).
- A suite's closing check is part of what it proves; when the protocol changed, the check had to change with it, and
  a returning agents layer cannot rely on the first one for seam 3: what S-24 and A-6 state instead is what to test.
- A job against the newest release shows a breaking release before the pin moves; it is worth having again once a
  release serves the protocol.

### Known problems at the time of removal

At `ec8ab42d`, `checks` still ran `pnpm --filter e2e identity`, whose script and file `0d7e62c7` had removed.

### A checklist to bring them back

1. Restore `steering.ts`, `agentlib.ts`, `restate-tools.ts`, `opencode-db.ts`, `opencode-teller.ts` and the agents'
   groups of `serve.ts` from `ec8ab42d`, with their scripts in `packages/e2e/package.json`, once the layer is back
   ([layer.md](layer.md)).
2. End each with the present closing check (`assertSessionObjectsDone`), not the old one.
3. Add their steps to `checks`, after the image's `restate-server` is installed, as at
   `3cc91b8f:.github/workflows/checks.yml`.
4. `restate-latest`: once a release serves the protocol, take the job from `24afef91:.github/workflows/nightly.yml`,
   start the release with the protocol's flag, and run `concurrency`, `explicit-recovery`, `versions`, `crash` and
   `turns` on it.
