# Bringing the agents layer back

> **A design record, not documentation.** The layer is described in [turns.md](turns.md),
> [conversation.md](conversation.md), [interruptions.md](interruptions.md) and [frameworks.md](frameworks.md), at
> `6bee9fec`. This page puts that record in the shape every trimmed item has here, and adds what those pages, written
> before the protocol change, could not say. A path written `<hash>:<path>` is at that commit.

## What it was and what it was for

`@restatedev/agents`: an AI agent as a Restate session object, one conversation per key, answered one message at a
time through crashes and kills, with the same conversation format, the same meaning of a turn and the same
interruptions (stop, steer, waits, approvals) for six frameworks (pi, LangGraph, Claude, DeepSeek, OpenCode,
agentlib). Its surface (`<framework>.agent`, `sessionObject`, `chat`, `prompt`, `messages`, `tool`, the Restate
tools, the companion, the client, webhooks) is listed in [README.md](README.md#what-the-layer-was).

## Where the last working code is

Three commits have the whole layer:

| Commit                  | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `6bee9fec` (2026-11-28) | the commit the record's pages cite; the protocol V7/V8, the outbox, the TypeScript fake runtime                                                                                                                                                                                                                                                                                                                                                                                                       |
| `c7bc08f3` (2026-12-03) | the head of `main`: `packages/agents` as at `6bee9fec` (only `packages/sessions/src/object.ts` and its README changed between them)                                                                                                                                                                                                                                                                                                                                                                   |
| `ec8ab42d` (2026-12-05) | the last commit of the protocol's line before the merge `8f701bb1`: the layer on the **explicit recovery protocol**, with `packages/sessions` still exporting every seam it used (`ec8ab42d:packages/sessions/src/internal.ts`). It differs from `6bee9fec` in `packages/agents` by `01204b88` (the context agentlib's tools get has `ctx.span`, which just runs, and a `ctx.request.attempt` that throws, since the journaled context counts no attempts) and `ec8ab42d` (pi's batched mode removed) |

`ec8ab42d` is where a rebuild should start: its sessions package is the present protocol, and its layer is the
record's. The seams are wired to the explicit recovery driver there, not only exported: the attempt's host context
(`ec8ab42d:packages/sessions/src/handler.ts`, `serveSession`) gives `genericCall`, `invocation(id).attach`,
`cancellation` and `cancelPreviousCalls` from `AttemptDriver` (`ec8ab42d:packages/sessions/src/driver.ts`), and
`start`, `attach`, `cancelled` and `cancelCalls` (`ec8ab42d:packages/sessions/src/object.ts`) reach them through
the attempt's scope. Its tests are `ec8ab42d:packages/agents/test/` (scripted models in `test/fakes/`, crash support
`test/support.ts`, the storage suites), its e2e suites `ec8ab42d:packages/e2e/steering.ts`,
`ec8ab42d:packages/e2e/agentlib.ts`, `ec8ab42d:packages/e2e/restate-tools.ts` and the agents' arms of
`ec8ab42d:packages/e2e/crash.ts`, and its CI `ec8ab42d:.github/workflows/checks.yml`. Whether those suites pass at
`ec8ab42d` on the runtime image is not recorded in the tree.

The layer left with `57886b34` (2026-11-29, "Sessions on their own, and @restatedev/ai"), brought onto this branch by
the merge `8f701bb1`; the examples that used it (`packages/examples/advanced/{factory,foreman,gateway,pairing}`,
`intermediate/`, `ui/`, `basic/{agentlib,chat,claude,deepseek,langgraph,memory,models,opencode}.ts`) and the
template's steps 09 to 16 (`packages/template/src/09_prompt.ts` to `16_pi_durable.ts`) went with it; all are at
`ec8ab42d`.

## What it stood on in `packages/sessions`

Seam by seam in [sessions-seams.md](sessions-seams.md); what each is at `3cc91b8f` in
[ground.md](ground.md#the-library-seams). In short: `Schema`, `database`, `sdk`, `served`, the `[kind]` key and the
test harness are present; `ScopeKey`, `rideCommit`/`flushRiders`, `reset`, `needing`, `definitionOf`, `start`,
`attach`, `cancelled`, `cancelCalls` and `withStoreWrapper` are gone, each still at `ec8ab42d`.

## The ground moved

What changes the layer's design on this branch, beyond the table of [ground.md](ground.md):

- **The companion's reason to exist is smaller.** A session handler can now wait for a named signal of its own
  invocation and suspend while it waits (`readSignal`, `sendSignal`, provisional). A tool's wait for a signal or an
  approval could be a signal of the turn's invocation instead of an awakeable in the companion. The companion still
  holds what must outlive an invocation and be read by views (the running turn for `status` and `stop`, the steering
  inbox, the revision); a design that keeps it must say what moved.
- **Stopping**: `cancelled(ctx)` and `cancelCalls(ctx)` are gone. A turn's work runs in `ctx.stoppable`, whose signal
  aborts with the `CancelledError` (S-15); the calls the attempt made are cancelled by the driver (S-23); a
  cancellation not told to a scope is owed to the next `ctx.db` call (S-19), so a turn's close after a stop must be
  written from inside the stoppable scope or with the cancellation already delivered, or its first write fails.
  `explicitCancellation` now only aborts the signal (S-17).
- **The steering `taken` through the outbox** becomes a `tx.send` in the commit's atomic group (S-31), with its own
  idempotency key (`taken:<first id>`), since this package no longer gives one.
- **The call records rode commits through `rideCommit`**, which is gone. Either add the riders back (they change
  nothing stored by sessions) or write the record inside each transaction that stores a call's result, which every
  framework's copy would then have to do.
- **Heartbeats only in scopes, a third of the inactivity timeout**: every model request in `ctx.stoppable` (not
  `ctx.working`), every tool's Restate call in `ctx.suspendable` so the invocation can suspend; and a wait the layer
  makes outside both lets the attempt go silent and be shut down ([batched-commits.md](batched-commits.md#why-it-was-removed)
  is what that cost pi).
- **"Not suspended on its own cancellation"** (seam 3) has nothing to guard: on this protocol an attempt names nothing
  it waits for, a cancellation wakes a suspended invocation (S-24, A-6), and the closing check that guarded it is gone
  ([testing.md](testing.md#the-closing-checks)).
- **A workflow's run once per id** used `start` and `attach`; both are gone from sessions. They are at `ec8ab42d`
  (`ec8ab42d:packages/sessions/src/object.ts`); whether the explicit recovery protocol's attach behaves as the old
  one for a refused `run` was not established.
- **No fake runtime**: the layer's own tests ran on `@restatedev/sessions/test/*` (an in-memory store, crash points
  swept), which is still there; anything that needs Restate (views' snapshots, suspension, cancellation timing) goes
  to `packages/e2e/test` or a script suite on the runtime image.

## What was learned the hard way

[lessons.md](lessons.md), whole: the orders of writes, the pitfalls of Restate, the database and the frameworks, what
was tried and dropped, the invariants the tests pin, and the mutants of past bugs
(`ec8ab42d:packages/agents/scripts/resurrect.ts`).

## Known problems at the time of removal

- The two `it.fails` of the OpenCode spike, `ec8ab42d:packages/agents/test/opencode-spike.test.ts` ("a (own, host
  closed): each running call fails with our result"; "d: a prompt queued (delivery 'queue') while a drain runs joins
  that turn at its next step"): findings about OpenCode recorded as tests that fail.
- At `ec8ab42d`, CI still ran `pnpm --filter e2e identity`, whose script and file `0d7e62c7` had removed
  ([testing.md](testing.md#e2e-suites-and-ci-jobs)).
- The open questions of [sessions-seams.md](sessions-seams.md) ("decide before the first release").

## A checklist to bring it back

1. Restore `packages/agents` from `ec8ab42d` (`git checkout ec8ab42d -- packages/agents`), as a separate package if
   that is the plan, and the e2e suites `steering.ts`, `agentlib.ts`, `restate-tools.ts`, the agents' groups of
   `serve.ts` and arms of `crash.ts`.
2. Re-add to `packages/sessions` (from `ec8ab42d`) the seams the layer still needs after the redesign above, behind a
   documented entry ([sessions-seams.md](sessions-seams.md), seam 1); for each, its test from `ec8ab42d`
   (`ride-commit.test.ts`, `scope.test.ts`, the `cancelled`/`start`/`attach` cases).
3. Move model requests to `ctx.stoppable` and tools' calls to `ctx.suspendable`; decide the companion's waits versus
   `readSignal`; send `taken` in the atomic group with its key.
4. Rebuild on `@restatedev/ai`'s pi (`withPi`'s pieces) rather than the layer's own copy of the adapter, keeping the
   schema names `restate-ai.*` ([sessions-seams.md](sessions-seams.md#what-the-layers-frameworks-imported-from-the-adapter-files)).
5. Write the layer's rules in `docs/semantics.md` with new ids (the layer predates the document), each with its test in
   section 8; the record's "Invariants the tests pin" ([lessons.md](lessons.md#invariants-the-tests-pin)) is the list
   to start from.
6. Run the restored suites on the runtime image (`pnpm --filter e2e steering`, `agentlib`, `tools`, `crash`), and
   bring back the mutants (`scripts/resurrect.ts`), each of which must still be killed.
