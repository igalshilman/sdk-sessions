# Turns and recovery

A **turn** is one call to `ask(ctx, ..., message, options)` — from submitting a user message to returning the assistant's final answer text. Because a turn can span multiple LLM round trips, parallel tool calls, process crashes, suspensions, and cancellations, understanding the exact recovery rules of each framework is essential.

## One request ID, one turn

By default, `ask` sets `requestId = ctx.request.id`. That automatically binds one Restate invocation to one framework turn across any number of attempts.

### Running multiple turns inside one invocation

If a single handler needs to run two sequential turns — for example, answering a question and then generating a one-line recap — **await them strictly in sequence** and give the second call a **deterministic, distinct `requestId`** derived from `ctx.request.id`:

```ts
confirm: async (ctx, question: string) => {
  const answer = await ask(ctx, options, question);
  const recap = await ask(ctx, options, 'Summarize your previous answer in one sentence.', {
    requestId: `${ctx.request.id}:recap`,
  });
  return { answer, recap };
};
```

- **Never pass `crypto.randomUUID()` as `requestId`.** On retry, a random ID generates a fresh identifier and submits the prompt a second time!
- **Never run two `ask` calls concurrently with `Promise.all` on the same key.** Restate serializes separate _invocations_ per key, not concurrent calls inside a single handler. Concurrent `ask` calls open two competing pi Harnesses, race two LangGraph runs from the same checkpoint (last writer wins), or boot two OpenCode hosts over the same database.

### Accepting a caller-supplied `requestId`

If your client generates a stable message ID (e.g., `msg-42`) so HTTP retries that accidentally create a second Restate invocation still deduplicate inside the conversation, forward it as `{ requestId }`:

```ts
chatWithId: (ctx, input: { id: string; message: string }) =>
  ask(ctx, options, input.message, { requestId: input.id }),
```

Always validate at your application boundary that a repeated `id` belongs to the same key and prompt text.

## Lifecycle of a normal turn

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Chat Attempt (ctx.stoppable)
    participant DB as Framework SQL Store
    participant M as Model Provider
    participant T as Tool Function

    C->>A: Submit prompt
    A->>DB: Look up or persist requestId
    A->>M: Model request #1 (model span)
    M-->>A: Assistant reply requesting tool C1
    A->>DB: Commit reply / checkpoint
    A->>T: Execute tool C1 (tool span)
    T-->>A: Tool result
    A->>DB: Commit tool result / checkpoint
    A->>M: Model request #2 (model span)
    M-->>A: Final assistant reply
    A->>DB: Commit final reply & settle turn
    A-->>C: Return answer text
```

All three adapters open a `ctx.stoppable` scope around the turn so heartbeats keep the attempt alive through slow LLM responses and tool work, while cleanly aborting on cancellation.

## Recovery when the same invocation retries

When Node crashes, gets evicted during a deploy, or resumes after a suspension, Restate starts Attempt 2 from line 1 with the **same `ctx.request.id`**.

### Case 1: Crash after the final answer committed, before returning to Restate

```mermaid
sequenceDiagram
    participant A1 as Attempt 1
    participant DB as Framework Store
    participant R as Restate Server
    participant A2 as Attempt 2

    A1->>DB: Commit final assistant answer
    Note over A1: Node dies before EndMessage reaches Restate!
    R->>A2: StartMessage (attempt = 2, same request.id)
    A2->>DB: Look up requestId -> already settled!
    DB-->>A2: Stored answer text
    A2-->>R: EndMessage (same answer, zero extra LLM calls)
```

All three adapters detect the already-completed turn and return the stored answer without issuing another LLM request. (If your handler wrote its own application receipt before or after `ask`, make sure that code is also idempotent!)

### Case 2: Crash or suspension mid-tool-call

Here the frameworks split sharply into two recovery models:

#### Model A — Deterministic tool replay (pi and LangGraph)

```mermaid
sequenceDiagram
    participant A1 as Attempt 1
    participant DB as Framework Store
    participant S as Downstream Service
    participant A2 as Attempt 2

    A1->>DB: Commit model reply containing tool call C1
    A1->>S: ctx.rpc(service, key, { idempotencyKey: "${ctx.key}:C1" })
    Note over A1: Attempt crashes or suspends before saving result!
    S->>S: Service commits effect under key "${ctx.key}:C1"
    A2->>DB: Load state -> finds pending tool call C1
    A2->>S: Re-run tool C1 with SAME idempotencyKey "${ctx.key}:C1"
    S-->>A2: Returns cached result (no duplicate effect!)
    A2->>DB: Commit tool result -> call model -> final answer
```

- **pi:** If the tool is declared `replay: 'safe'`, pi re-executes it with the **same `callId`**. If the tool is _not_ marked `replay: 'safe'`, pi does **not** re-run it — instead, it injects an error tool result telling the model the tool was interrupted and may have partially run.
- **LangGraph:** Finds `requestId` on the latest `HumanMessage` with `state.tasks.length > 0` and calls `app.invoke(null, config)`. LangGraph skips already-checkpointed tasks and re-executes pending tool calls under the **same `config.toolCall.id`**.

#### Model B — Model-mediated restart (OpenCode)

```mermaid
sequenceDiagram
    participant A2 as Resuming Attempt 2
    participant OC as OpenCode Session (ses_main)
    participant M as Model Provider
    participant S as Downstream Service

    A2->>OC: host.sweep (SessionRestart.resumeSuspendedSessions)
    OC->>OC: Mark cut-off tool interrupted + append restart notice
    A2->>M: Ask model how to continue from recovered session
    alt Model re-calls the tool
        M-->>A2: Tool call with a BRAND NEW call ID!
        A2->>S: Re-issue RPC using effect-based idempotencyKey
        S-->>A2: Existing receipt
    else Model answers directly without re-calling
        M-->>A2: Final reply (unaware of earlier tool result!)
    end
```

In OpenCode, a cut-off tool call is **never** re-executed directly under its old call ID. `SessionRestart` marks the tool interrupted, appends a restart notice, and hands control back to the model — which may either re-call the tool under a new ID or answer without calling it at all. That is why OpenCode tools should prefer **awaiting `ctx.rpc` directly** (holding the process) rather than `ctx.suspendable`, and why idempotency keys in OpenCode must be derived from **effect fields** (or a caller-supplied operation ID) rather than the tool call ID.

## Provider errors and retry policies

The three frameworks handle LLM HTTP errors and process cut-offs very differently:

| Adapter       | Retryable model errors (5xx, 429, network)                                                                                                        | Permanent refusals (400, 401, 403, context overflow)                                                                                                                                                             | Interaction with process crashes (cut-offs)                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **pi**        | Retried internally by pi (`settings.retry`, default **3 retries**, 2 s base delay). Exhaustion throws `TerminalError('unanswered: model_error')`. | Fails via pi's retry policy → `TerminalError('unanswered: model_error')`.                                                                                                                                        | **Important:** Cut-off model requests share `settings.retry`'s counter! On the 4th combined cut-off or model error, pi gives up with `TerminalError('unanswered: interrupted')`. (`restartLimit: Infinity` does _not_ override `settings.retry`.) |
| **LangGraph** | Left as non-terminal errors → **retried by Restate** with Restate's retry policy (no hardcoded cap in adapter).                                   | `terminalOf()` maps model HTTP `4xx` (except `408, 409, 425, 429`), `ContextOverflowError`, `GraphRecursionError`, `InvalidUpdateError`, and `EmptyInputError` to **`TerminalError`** (no provider text leaked). | Process cut-offs are retried cleanly by Restate with no shared counter.                                                                                                                                                                           |
| **OpenCode**  | Retried internally by OpenCode (**up to 10 retries per step**). Exhaustion throws `TerminalError('unanswered: failed')`.                          | Fails step → `TerminalError('unanswered: failed')` (provider message stays on span).                                                                                                                             | Refused turn's user message stays in `ses_main` unanswered; re-sending shows both user messages to the model.                                                                                                                                     |

## What happens when a new invocation hits unfinished work

Suppose an operator administratively **kills** an invocation (ending it without giving the adapter a chance to run cleanup), or a handler wrote to `ctx.db` _before_ calling `ask` so an owed cancellation hit that DB call before `ask` ever ran. When the **next** chat message arrives on the same key, each adapter reconciles the abandoned turn differently:

| Adapter       | What the next new prompt does with abandoned unfinished work                                                                                                                                                     | Key precaution                                                                                                                                                                                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **pi**        | **Finishes the prior run first** before answering the new prompt — including re-running any `replay: 'safe'` tool under its **original `callId`** (now inside the _new_ invocation!).                            | Key pi tools on `${ctx.key}:${callId}` (never `ctx.request.id`), and keep `ask` first in your handler so owed cancellations reach `ask` to store `root.abort()`.                                                                                                              |
| **LangGraph** | Runs `answersToOpenCalls()` to append a synthetic error `ToolMessage` (`"This tool call was cancelled before it finished."`) for every open `tool_call`, then appends the new `HumanMessage` and runs the graph. | The synthetic error does **not** mean the callee failed — check domain receipts. Also, do not re-ask an abandoned old `requestId` _after_ a newer human message has arrived (it returns the last message before the next human message, which may not be an assistant reply). |
| **OpenCode**  | `host.sweep` resumes the abandoned execution ahead of the new prompt. Any re-issued tool gets a **new call ID** and runs under the **new invocation's `ctx.request.id`**.                                        | Keep `ask` first in your handler so owed cancellations trigger `interruptClaimed()` to release the session claim. For strict at-most-once across kills, use a caller-supplied operation ID or callee-side deduplication.                                                      |

Next, let's put these rules into practice when writing durable, retry-safe tools in [Tools and side effects](tools.md).

[Turn sequences](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/turns.md) · [Recovery and interruption limits](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/limits.md) · [Turn semantics](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#3-turn) · [Turn tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/test/semantics.test.ts)
