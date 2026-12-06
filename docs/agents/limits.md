# Known limits

This page lists what a pi agent on a session object does today that you may
not expect, and what you can do about each now. An item with an id is stated
exactly by that rule or assumption of the specification; the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions) name the
alternative under consideration for the limits that have one.

## Turns

**A cancellation of an invocation suspended in a turn does not cancel the
call it was suspended on** (S-24, C-7). The turn ends cancelled; the tool's call runs to
its end. Today: if the callee must stop with the turn, do not await its call
in `ctx.suspendable`. A call awaited while the attempt is kept alive is
cancelled with the turn (C-6), at the cost of holding the process while it
waits.

**A tool call cut off by a kill reads as aborted, even when its effect
landed** (T-16). When the process dies during a tool call and the
invocation is then killed in Restate, no attempt finishes the turn. The next
invocation on the key aborts the run it left, and pi answers the open tool
call with the error result "Tool <name> was aborted", whatever the tool had
done: a call it made to another service may have completed, and the history
does not say. The model sees only that result, so it cannot confirm the
effect. Today: let Restate retry the invocation rather than kill it: the
retry resumes the turn, runs a `replay: 'safe'` tool again under the same
call id, and its keyed call gets the callee's result (T-14, A-9). When you must
kill it, look at the callee: `books`'s view `moves`
([tools](tools.md#calling-another-service)) lists every transfer, and a
tool that reads it lets the model see whether the move landed.

**A cancellation of an invocation waiting for its retry takes effect only
when the retry is due** (A-13, C-8). Today: keep Restate's retry delays
short.

**`messages()` can write** (T-6). On a key whose framework tables are
missing, reading the history creates them (pi's tables). In an invocation
whose earlier closure opened pi for writing and wrote nothing, it records
the writer row (T-16). Today: nothing to do; expect such a history read to
make a commit.

**Using the closure's objects after it ended is a plain `Error`** (T-4),
which Restate retries. Today: await everything that uses `ask`,
`messages()` or `harness()` before the closure
returns.

## pi

**The second of two asks made at once never settles if the first fails**
(T-3). pi keeps an input queued behind a run that failed
(`settings.afterFailedRun: 'keep'`, its default) and starts nothing, in this
attempt and in every retry. Unless the first's error ends the closure
(`Promise.all`), the invocation waits until it is cancelled or killed, and
the key's later invocations wait behind it. Today: make the asks one after the other, or
set `settings: { afterFailedRun: 'withdraw' }`, and the second rejects with
`unanswered: run_failed`.

**A request id made at random makes a retry a second turn** (T-3). The
retry does not find the earlier submission: it keeps the earlier run and
submits the message again, and a tool the model calls runs in each turn.
Today: use an id the same on every attempt (the default, the invocation id,
or one made from it or from the handler's input).

**Two closures at once on a key are not supported** (T-3), and a closure
open after its `ask` runs a later closure's cut-off turn in its own Harness
on a retry (T-12). pi has one Harness per storage. Today: await each
`pi(ctx, …)` before the next, and give every closure the same tools (the
`tools` option).

**A model request cut off four times is never answered** (T-13). pi counts
each cut-off (a crash, or an attempt shut down) with its model errors against
one retry policy, `settings.retry` (3 retries by default). The fourth failure
of either kind ends the turn with a `TerminalError`, which Restate does not
retry; `restartLimit: Infinity` does not change it. Today: `withPi` passes
`settings.retry` to pi unchanged, so a higher `maxRetries` allows more
cut-offs, and more model retries too.

**pi's background compaction is cut off at the closure's end** (A-48). Once a
conversation's context passes `contextWindow - reserveTokens - backgroundTokens`,
pi starts a compaction in the background, a summarization request to the
model. The closure's end closes pi, which aborts it unless it has finished,
and the next turn runs it again: with turns shorter than a summarization,
each turn past that point pays for a summarization request that is cut off,
until the context passes `contextWindow - reserveTokens`, where pi compacts
inside the turn. pi's `waitForIdle` does not wait for it.
Today: set `settings: { compaction: { backgroundTokens: 0 } }`. pi then starts
no background compaction, and compacts inside the turn whose context passes
`contextWindow - reserveTokens`, before that turn's model request: that turn
waits for one summarization request more.

**A conversation keeps the agent it was created with** (A-46). The `agent`
option applies when a key's first `ask` creates the conversation; deploying
another model or other instructions does not change keys that have chatted.
Today: call pi's `configure` on the root, through `harness()`
([pi](pi.md#the-agent-of-a-conversation)).

**pi's waits between retries keep nothing alive.** pi's backoff before it
requests again (and a provider's `Retry-After`, up to `maxAgentDelayMs`, a
minute by default) runs outside any scope, and so does a parked tool's wait.
A wait longer than Restate's inactivity timeout gets the attempt shut down,
and Restate runs the invocation again; the next attempt resumes the turn
from what pi stored (read in pi; no test waits that long). Today: nothing to
do; to avoid the restart, keep `settings.retry`'s delays under the
inactivity timeout.

**A task an extension defines is not kept alive.** `keptTools` wraps the
tools of every extension, and `keptModels` the model requests, but an
extension's own durable tasks (`tasks`) run as pi runs them: their work
outside a model request keeps the attempt alive no more than any other code,
and does not get the stop signal. Today: do long work in a tool.

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions)
lists every limit, the sessions' own included, with the rule that decides
it and the alternative.
