# Testing: the fake runtime, the suites and CI jobs that went, and what no test observes

> **A design record, not documentation.** This describes code that is no longer in this tree. A path written
> `<hash>:<path>` is at that commit (`git show <hash>:<path>`). The rules cited are those of `docs/semantics.md` at
> `3cc91b8f`; section 8 there names the test that observes each.

## The fake runtimes

### What they were and what they were for

- **Restate's side in TypeScript.** `packages/sessions/test/wire.ts` wrote and read the service protocol by hand
  (frames, protobuf fields, message types); `vm-support.ts` started the attempt's VM with chosen input and state and
  named the messages Restate sends (V8, ephemeral state reads); `side.ts` played Restate for a whole attempt with wire
  bytes: it held the object's state, answered reads, stored writes, acked what asked for it, answered calls, and
  could cancel the invocation or shut the attempt down at a moment the test chose. With it a unit test could put a
  cancellation or a shutdown on any frame of an attempt, without a server.
- **shared-core's fake runtime**, bound by the addon behind a cargo feature (`FakeRuntime`, feature `fake_runtime`), on
  which the wire tests of the explicit recovery protocol ran for a short while (`cefd1cf3`), until they moved to a
  real server (`0d7e62c7`).

### Where the last working code is

| What                                         | Last commit, paths                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| the TypeScript fake, on the protocol V7/V8   | `3996a708:packages/sessions/test/side.ts`, `3996a708:packages/sessions/test/vm-support.ts`, `3996a708:packages/sessions/test/wire.ts` (the same on `main` at `c7bc08f3`)                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| the same, rewritten for the new protocol     | `cefd1cf3:packages/sessions/test/side.ts`, `cefd1cf3:packages/sessions/test/vm-support.ts`, `cefd1cf3:packages/sessions/test/wire.ts`, `cefd1cf3:packages/sessions/test/fake.ts`; removed in `0d7e62c7` (2026-12-04)                                                                                                                                                                                                                                                                                                                                                                                               |
| shared-core's fake runtime, bound            | `cefd1cf3:packages/sessions/native/src/fake_runtime.rs` (and the feature in `cefd1cf3:packages/sessions/native/Cargo.toml`); removed in `0d7e62c7`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| the tests that drove the fake, on `3996a708` | `handler.test.ts` (a handler served on the VM, a real `ctx.db` over the object's state), `driver.test.ts`, `endpoint.test.ts`, `saga.test.ts`, `transaction-cancel.test.ts`, `shutdown-cancel.test.ts` (a suspension on a call, and whether a cancellation meanwhile reaches the invocation), `commit-hook.test.ts`, `vm.test.ts` (the binding alone, on the wire), `vm-tick.test.ts` (how often the addon asks JavaScript to tick), `suspendable.test.ts` and `working-signal.test.ts` (`ctx.suspendable` and the stop signal with heartbeats observed), `semantics.test.ts`; all under `packages/sessions/test/` |

They went from this branch with the merge `8f701bb1`, which took the protocol line's tests (`0d7e62c7`) over the
sessions-and-ai line's.

### What replaced them

- `packages/e2e/test` (vitest, testcontainers): session objects on the runtime image, `protocol.test.ts`,
  `saga.test.ts`, `transaction-cancel.test.ts`, `endpoint.test.ts` (discovery, the 415, request signing; it took over
  `identity.ts`), `semantics.test.ts`; skipped without Docker or the image (`RESTATE_IMAGE`).
- `3cc91b8f:packages/sessions/test/driver.test.ts`: the driver over a VM that records its actions and returns queued
  notifications; `3cc91b8f:packages/sessions/test/stop.test.ts`: the scopes, pauses and the stop signal; and
  `3cc91b8f:packages/sessions/test/semantics.test.ts` on `sqlAttempt`.

### The cases that could not be re-homed

Compared title by title, the protocol line's last fake-runtime suites (`08f5c7b1`) with their real-server
successors at `3cc91b8f`:

| Old case (at `08f5c7b1`, the parent of `0d7e62c7`; the file under `packages/sessions/test/`)                                                                                                                      | Why it has no successor                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `transaction-cancel.test.ts` "1: a sweep of the signal over every answer the attempt waits for"                                                                                                                   | a server cannot put the cancellation on a chosen answer                                                              |
| `transaction-cancel.test.ts` "4: shut down while the commit's result is outstanding: not CancelledError, and rows and send agree", and "4b: the commit's wait fails with AttemptShutDown, as a call's await does" | a server cannot shut the attempt down between a commit's group and its result (S-2's clause no test observes)        |
| `saga.test.ts` "d (known limitation): a signal on the commit of `reserved` is carried to the charge call, which is issued, rejects, and is not cancelled"                                                         | the same window; the successor "f" is a suspension, not a crash, in the middle of compensating                       |
| `protocol.test.ts` "a rider rides the commit, its rows and the send in one group"                                                                                                                                 | the riders are gone ([ground.md](ground.md#the-library-seams))                                                       |
| `endpoint.test.ts` "tells a Restate that takes no manifest v6 that it is too old"                                                                                                                                 | the image takes manifest v6; no older server is run                                                                  |
| `vm.test.ts`, `vm-tick.test.ts`, `handler.test.ts`, `commit-hook.test.ts`                                                                                                                                         | they fed the VM bytes directly; nothing at `3cc91b8f` tests the binding or the tick scheduling apart from the server |

The sessions-and-ai line's `suspendable.test.ts` and `working-signal.test.ts` observed the heartbeats frame by frame;
at `3cc91b8f` the unit tests count scopes and pauses (`stop.test.ts`) and the server tests see work kept alive past
the inactivity timeout, which is why S-8, S-9 and S-26 say what no test observes.

## Rules no test observes

Each rule says it in its own text ("Not observed by a test: ..."). At `3cc91b8f`: S-2 (a commit whose group was not
applied is not found), S-6 (the "is gone" failure of a view), S-8 (a database call waiting on Restate counts as
keep-alive), S-9 (when each beat is written on a server), S-12 (the close timeout, the end after a VM failure), S-14
(a call already waiting on Restate as the attempt ends), S-20 (a `ctx.db` call under way as the cancellation
arrives), S-21 (an owed cancellation not delivered once the attempt ended), S-22 (on a server, a function that failed
before the cancellation arrived), S-23 (a call whose id had not arrived; a call whose result had arrived), S-26 (on a
server, two `ctx.suspendable` in one scope, a database call inside `fn`, the cancellation of a paused scope), S-30 (a
negative delay counted as 0). Section 7's "Rules this document states inexactly" lists rules whose tests would not
notice a change that makes them false.

Most of these are windows the fake runtime could hold open: a test that brings one back needs either a fault point in
the driver (a hook at which a test can end the attempt or deliver the cancellation) or a server that can be paused
between two frames.

## e2e suites that went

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

`steering`, `agentlib`, `tools`, the agents' groups of `serve.ts` and the OpenCode hooks went with the agents layer (`57886b34`, onto this
branch by `8f701bb1`); `identity` with the fake runtime (`0d7e62c7`).

## CI jobs

| Job or step                                                                                     | Last commit, path                                                             | Why it went                                                                                                              |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `checks`: the agents' tests again, and `steering` and `crash` again, with `PI_COMMITS: effects` | `a333cc1b:.github/workflows/checks.yml`                                       | the batched mode was removed ([batched-commits.md](batched-commits.md))                                                  |
| `checks`: `tools`, `steering`, `agentlib`, `identity`                                           | `ec8ab42d:.github/workflows/checks.yml`                                       | their suites went (above); at `ec8ab42d` the `identity` step still ran though `0d7e62c7` had removed its script and file |
| `nightly`: `restate-latest`, every server suite on the newest `restate-server` release          | `24afef91:.github/workflows/nightly.yml`                                      | no release serves the explicit recovery protocol; it would fail on every release until one does (`68f7f978`)             |
| `nightly`: the server suites on macOS                                                           | `24afef91:.github/workflows/nightly.yml` (the `platforms` matrix)             | the runtime image is Linux only; at `3cc91b8f` they run on arm64 Linux alone                                             |
| every job: `restate-server` from `@restatedev/restate-server` 1.8.0                             | `c7bc08f3:.github/workflows/checks.yml`, `c7bc08f3:packages/e2e/package.json` | replaced by the binary copied out of the runtime image (`f7bb1270`, `68f7f978`)                                          |

To restore `restate-latest` once a release serves the protocol: take the job from `24afef91:.github/workflows/nightly.yml`,
start the release with the protocol's flag (as `3cc91b8f:packages/e2e/restate-server.ts` does for `RESTATE_SERVER`), and
run `concurrency`, `explicit-recovery`, `versions`, `crash`, `turns` on it.

## The closing checks

Every e2e suite ends with a check of what Restate recorded. It changed three times on this branch:

| At                                                      | What each suite asked at its end                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `c7bc08f3:packages/e2e/suspensions.ts` (and `6bee9fec`) | whether an invocation was suspended on its cancel signal (signal 1) and nothing else, which only a cancellation resumes (`assertNoneSuspendedOnCancellationAlone`): the guard of the agents layer's "a turn is not suspended on its own cancellation" (seam 3)                       |
| `fd258642:packages/e2e/suspensions.ts`                  | the attempt record of the explicit recovery protocol (`AttemptEnded` / `AttemptStarted` events): what woke each suspension, and that none was left suspended                                                                                                                         |
| `cfdb82e0`, then `3cc91b8f:packages/e2e/suspensions.ts` | no assertion on suspensions (an attempt names nothing it waits for, so there is no suspension on the cancel signal alone to look for); instead, whether an invocation of one of the suite's session objects is left suspended or unfinished (`assertSessionObjectsDone`, `e76b8b79`) |

A returning agents layer cannot rely on the first check for seam 3: on this protocol there is no such suspension to
find, and what S-24 and A-6 state instead is what to test.
