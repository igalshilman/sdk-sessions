# Known limits

This page lists what an agent on a session object does today that you may
not expect, grouped by framework, and what you can do about each now. An item with an id is stated
exactly by that rule or assumption of the specification; the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions) name the
alternative under consideration for the limits that have one.

## Across the frameworks

**A cancellation of an invocation suspended in a turn does not cancel the
call it was suspended on** (S-24, C-7), in pi, LangGraph and OpenCode alike. The turn ends cancelled; the tool's call runs to
its end. Today: if the callee must stop with the turn, do not await its call
in `ctx.suspendable`. A call awaited while the attempt is kept alive is
cancelled with the turn (C-6), at the cost of holding the process while it
waits.

**A cancellation of an invocation waiting for its retry takes effect only
when the retry is due** (A-13, C-8). Today: keep Restate's retry delays
short.

**A failed model request ends the turn in pi, and in LangGraph only on a
non-retryable 4xx or terminal error** (T-15, T-24). pi retries inside the
attempt under `settings.retry`, then ends the turn on any model error;
LangGraph's `ask` ends the turn at once on any error in the run that carries an
HTTP 4xx status other than 408, 409, 425 and 429 (or LangChain's
`ContextOverflowError`, or LangGraph's `GraphRecursionError`,
`InvalidUpdateError` or `EmptyInputError`), naming the error or status only,
and leaves every other failure (a 5xx, a 429, a network error) to Restate's
retries. Today, in LangGraph: to end the turn on another error you choose,
catch it around `ask` and throw a `TerminalError` (`ask` passes an existing
`TerminalError` through unchanged). Otherwise Restate retries as its retry
policy says; this package sets no limit.

**pi's `messages()` can write** (T-6). On a key whose pi tables are
missing, reading the history creates them. In an invocation
whose earlier closure opened pi for writing and wrote nothing, pi's
`messages()` records the writer row (T-16). LangGraph's `messages(ctx.db)`
writes nothing in a handler or a view. Today: expect a pi history read on a new
key to make a commit.

**Using pi's closure objects after it ended is a plain `Error`** (T-4),
which Restate retries. Today: await everything that uses `ask`,
`messages()` or `harness()` before the closure returns.

## pi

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

## LangGraph

**A thread's storage grows with each step's whole state.** `SqlCheckpointSaver`
keeps every checkpoint and stores the whole state per checkpoint (as
`@langchain/langgraph-checkpoint-sqlite` does), so a thread's storage grows
with its length. Today: call `saver.deleteThread(threadId)` when a thread is no
longer needed.

**One scope for the whole run: concurrent work beside a suspending tool**
(U-4). `ask` runs the graph in a single `ctx.stoppable` scope. While one tool
waits in `ctx.suspendable`, that scope is paused, so another tool running at
the same time is not kept alive in its own work. Today: wrap a tool's own long
work in `ctx.working`.

**Any 4xx error in the run ends the turn** (T-24). `ask` does not distinguish
a model provider's 4xx refusal from another error in the run carrying a
non-retryable 4xx status (other than 408, 409, 425 and 429). Today: catch and
map non-model 4xx errors inside your tool or node if they should be retried.

**A graph that removes the request's message asks it again on a retry**
(T-21). `ask` finds its retry by a message whose id is the request id. Today:
do not remove that message from the state during the run.

**A request id made at random makes a retry a second turn** (T-3, T-21). The
retry does not find the message: it puts the message in again, after an
error answer to the tool calls the cut-off run left open, and a tool the
model calls runs in each turn. Today: use an id the same on every attempt.

**An id whose run never ended returns a non-answer once another message
followed it** (T-21). `ask` under the id of a message whose turn was
cancelled, or left by an invocation never retried, returns the last message
before the next one: the message itself (stopped in a model request) or the
error answer to its open tool call. Today: when such an id may come back,
read the thread with `messages(ctx.db)` and look for an AI reply after it.

**A node that adds a human message is taken for the end of the turn**
(T-21). `ask` tells a turn by its human message. A graph whose node adds a
`HumanMessage` during the run, cut off after it by a crash, is not resumed by
the retry: `ask` returns the last message before the node's, the request
itself when nothing came between. Today: have such a node add another kind of
message, or resume such a run with your own `invoke(null, config)`.

**Two asks at once on one thread are two runs at once** (T-3). `ask` does
not queue: each reads the thread and runs the graph, as two `invoke`s of
one thread would on any host. Today: make the asks one after the other.

**A left turn's open tool calls are answered as cancelled, even when their
effect landed** (T-26). A turn whose invocation was cancelled or killed in a
tool call leaves the call open; the next message goes in after an error
answer to it ("This tool call was cancelled before it finished."), whatever
the tool had done. Today: let Restate retry the invocation rather than kill
it; when you must, look at the callee.

**Open tool calls are answered out of position** (T-26). For a call before
the thread's last message, the error answer goes after that message, not
after the call. Today: nothing to do.

**What a tool does is beside its span, not under it** (T-40). LangChain's
callbacks open the spans, and nothing runs inside them, so in Restate's UI a
tool's calls and commits are shown beside the tool's span. Today: to have a
tool's work under a span of its own, wrap it in `ctx.span` in the tool.

## OpenCode

**`messages()` must run in a handler and runs OpenCode's migrations** (T-6,
T-43). Booting OpenCode runs its SQLite migrations on the `opencode` database,
so `messages(ctx, options)` cannot run in a view. Today: read OpenCode history
from a handler.

**A cut-off tool call gets a new id on resume** (T-41, A-53). After a crash or
suspension, OpenCode's `SessionRestart` marks the cut-off call as interrupted,
appends a synthetic restart notice, and asks the model again, which emits a new
call id. A tool cannot build an idempotency key from OpenCode's call id. Today:
key calls by `ctx.request.id`, the tool name, and the explicit fields that
identify the effect, and put callee-side idempotency on any effect that must
run once regardless of what the model sends ([OpenCode](opencode.md#tools)).

**`ctx.suspendable` costs one extra model request and a restart notice per
suspension** (U-9, U-10). `ask` runs the turn in one plain `ctx.stoppable`
scope; pausing it in `ctx.suspendable` lets Restate suspend the invocation,
which looks like an interrupted attempt to OpenCode on resumption. While the
scope is paused, concurrent sibling tools' own work is also not kept alive
unless wrapped in `ctx.working`. Today: await `ctx.rpc` directly to hold the
process without the extra request, or suspend at that cost.

**What a tool does is beside its span, not under it, and model spans cover the
whole step** (T-47). OpenCode's plugin hooks and bus events open and close the
spans, and nothing runs inside them, so a tool's calls and OpenCode's database
commits appear beside the spans in Restate's UI. Because
`session.step.streamed` carries no status and fires before mid-stream failures,
each `model <provider>/<model id>` span closes on `session.step.ended`,
`session.step.failed`, or `session.retry.scheduled` and overlaps its `tool`
spans. Today: wrap a tool's own work in `ctx.span` if you want its calls nested
under a span.

**Streamed text deltas are batched for about 100 ms** (C-12, C-14). When a turn
is interrupted mid-stream, the last moments of streamed text may not have been
flushed to storage yet. Today: treat cancelled turns as unanswered.

**A tool that ignores `signal` holds cancellation for OpenCode's ~5 s grace
window** (C-13). OpenCode waits its interrupt grace window before forcing the
turn to end, after which the invocation ends with `CancelledError` and the
tool's promise continues running in the process. Today: pass `signal` to slow
work inside tools.

**A turn left by another invocation (including one cancelled while suspended or
between attempts) is resumed before the next message, and its tools run under
the new invocation id** (C-7, T-48, U-10). When a turn is cancelled while
suspended or between attempts, its retry starts with the cancellation already
delivered and `ask` rejects at its first line without booting OpenCode, leaving
the turn active in the `opencode` database. The next invocation's
`SessionRestart.sweep()` resumes that left turn before answering the new
message, marking any cut-off tool call interrupted and asking the model again
inside the new invocation. Because the tool then runs under a new call id and
the **new** invocation's `ctx.request.id`, a key built from `ctx.request.id`
(as in the examples) does not match the earlier invocation's callee call and
invokes the callee a second time. Today: for an effect that must happen at most
once even if its invocation is cancelled while suspended or killed, key it by a
caller-supplied id independent of `ctx.request.id` or enforce idempotency at
the callee.

**Two asks at once (`Promise.all`) boot two hosts on one database** (T-3).
Today: await each `ask` before starting the next.

**Host filesystem touches with discovery off** (T-46, A-51). Discovery of
project, global, and system config, instructions, skills, and `auth.json` is
unconditionally off, and `core/environment` is omitted from prompts, but
OpenCode 2.4.5's runtime still probes `~/.aws/*` and `~/.config/gcloud/*` and
creates empty XDG/temp directories (`~/.local/share/opencode`,
`~/.config/opencode`, `~/.local/state/opencode`, `~/.cache/opencode`,
`/tmp/opencode`). Today: run in a container or restricted environment if those
paths must not be touched.

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions)
lists every limit, the sessions' own included, with the rule that decides
it and the alternative.
