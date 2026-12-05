# Known limits

This page lists what a pi agent on a session object does today that you may
not expect, and what you can do about each now. Each
item is a row of the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions), where the
alternative under consideration is named too.

## Turns

**A cancellation of an invocation suspended in a turn does not cancel the
call it was suspended on** (S-24, C-7). The turn ends cancelled; the tool's call runs to
its end. Today: if the callee must stop with the turn, do not await its call
in `ctx.suspendable`. A call awaited while the attempt is kept alive is
cancelled with the turn (C-6), at the cost of holding the process while it
waits.

**A cancellation of an invocation waiting for its retry takes effect only
when the retry is due** (A-13, C-8). Today: keep Restate's retry delays
short.

**`messages()` can write** (T-6). On a key whose framework tables are
missing, reading the history creates them (pi's tables). Today:
nothing to do; expect a history read of a new key to make a commit.

**Using the closure's objects after it ended is a plain `Error`** (T-4),
which Restate retries. Today: await everything that uses `ask`,
`messages()` or `harness()` before the closure
returns.

## pi

**A model request cut off four times is never answered** (T-13). pi counts
each cut-off (a crash, or an attempt shut down) with its model errors against
one retry policy, `settings.retry` (3 retries by default). The fourth failure
of either kind ends the turn with a `TerminalError`, which Restate does not
retry; `restartLimit: Infinity` does not change it. Today: `withPi` passes
`settings.retry` to pi unchanged, so a higher `maxRetries` allows more
cut-offs, and more model retries too.

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions)
lists every limit, the sessions' own included, with the rule that decides
it and the alternative.
