# pi

The **`@restatedev/agents/pi`** integration runs [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi-durable)'s `Harness` directly over the key's SQLite database (`ctx.db`). Every `ask` opens the Harness over `restate_pi_*` tables, submits the prompt under a stable `requestId`, waits for the submission to settle, and closes the Harness cleanly.

## Installation

```sh
npm install @restatedev/sessions@0.14.1 @restatedev/agents@0.14.1 \
  @earendil-works/pi-ai@~1.8.0 @earendil-works/pi-durable@~1.8.0 @earendil-works/chord@~1.8.0
```

> Import models and providers from `@earendil-works/pi-ai` subpaths (such as `@earendil-works/pi-ai/models` and `@earendil-works/pi-ai/providers/openai`) rather than the root barrel so you don't eagerly load every model provider SDK, and import tool parameter builders (`int`, `obj`, `str`) from `@earendil-works/pi-schema`.

## Complete example: a teller agent with a replay-safe tool

```ts
import * as restate from '@restatedev/sessions';
import { ask, messages, openStorage, type PiOptions } from '@restatedev/agents/pi';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { int, obj } from '@earendil-works/pi-schema';
import { createRegistry, defineTool, Harness } from '@earendil-works/pi-durable';

// Separate ledger object that owns authoritative transfer receipts
const books = restate.sessionObject({
  name: 'books',
  schema: [
    'CREATE TABLE moves (id TEXT PRIMARY KEY, src INTEGER NOT NULL, dst INTEGER NOT NULL, amount INTEGER NOT NULL)',
  ],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO moves (id, src, dst, amount) VALUES (?, ?, ?, ?)', [
        ctx.request.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return { ok: true, id: ctx.request.id, ...move };
    },
  },
  views: {
    moves: (ctx) => ctx.db.query('SELECT id, src, dst, amount FROM moves ORDER BY rowid'),
  },
});

const models = createModels();
models.setProvider(openaiProvider());

const transferTool = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Transfer an integer amount from one account to another',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.key}:${callId}`;
      const receipt = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: JSON.stringify(receipt) }] };
    },
  });

const piOptions = (ctx: restate.SessionContext): PiOptions => ({
  models,
  agent: {
    model: { provider: 'openai', modelId: process.env.MODEL_ID ?? 'gpt-4o-mini' },
    systemPrompt: 'You are a careful bank teller. Use the transfer tool to move funds.',
  },
  tools: [transferTool(ctx)],
  settings: {
    // Run compaction in-turn so closing the Harness never aborts background compaction
    compaction: { backgroundTokens: 0 },
  },
});

const teller = restate.sessionObject({
  name: 'pi_teller',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, piOptions(ctx), message),
    confirm: async (ctx, message: string) => {
      const answer = await ask(ctx, piOptions(ctx), message);
      const summary = await ask(ctx, piOptions(ctx), 'Summarize the transfer in one line.', {
        requestId: `${ctx.request.id}:summary`,
      });
      return { answer, summary };
    },
    history: (ctx) => messages(ctx, piOptions(ctx)),
    reconfigure: async (ctx, modelId: string) => {
      const harness = await Harness.open(
        await openStorage(ctx.db),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      try {
        const root = await harness.root(BACKGROUND_CONTEXT);
        await root.configure({ model: { provider: 'openai', modelId } }, BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    },
  },
});

await restate.serve(books, teller);
```

## Exported API surface

| Export                                    | Signature / Purpose                                                                                                                                             |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask(ctx, options, message, askOptions?)` | Runs one durable pi turn inside `ctx.stoppable`. Returns the assistant reply text (`Promise<string>`).                                                          |
| `messages(ctx, options)`                  | Opens a read-only Harness on `ctx.db` and returns `readonly Message[]`. **Must run in a handler** (not a view).                                                 |
| `openStorage(db, prefix = 'restate_pi_')` | Returns a `SqliteStorage` backed by `new SqlDatabase(db)`. Used when calling `Harness.open` directly (e.g., `root.configure`).                                  |
| `SqlDatabase`                             | Adapter implementing pi-durable's `SqliteDatabase` over `restate.Database` (wraps `runCounted` + `SELECT changes()` safely inside transactions).                |
| `spans(ctx, signal?)`                     | Creates the default `TelemetryContext` bridging `pi.ai.request` / `pi.ai.poll` → `model <provider>/<model>` and `pi.durable.phase` (`pi.tool`) → `tool <name>`. |
| `PiOptions<Tool>`                         | Extends `Omit<HarnessOptions<Tool>, 'registry' \| 'readOnly'>` with `{ tools?, agent?, context? }`.                                                             |
| `AskOptions`                              | `{ requestId?: string }` (defaults to `ctx.request.id`).                                                                                                        |

## How recovery, cancellation, and retries work in pi

### 1. Submission deduplication and `restartLimit: Infinity`

`ask` passes `requestId` straight to `root.submit({ type: 'input', content: message, requestId })`. On retry, pi returns the existing submission:

- If already settled (`status === 'done'`), `ask` reads the stored assistant answer entry and returns immediately with zero LLM calls.
- If interrupted mid-tool, pi replays every tool marked `replay: 'safe'` under its **original `callId`**, and injects an error result for tools without `replay: 'safe'`.
- Because every Restate attempt restart or suspension looks like a Harness restart, the adapter sets `settings.restartLimit = Infinity` unless you override it explicitly.

### 2. Model retries vs. cut-off attempts

pi manages LLM retries internally under `settings.retry` (default: **3 retries**, 2 s base delay). **Important caveat:** process crashes/cut-offs during a model request **increment the same retry counter** as HTTP model errors! On the 4th combined failure, pi settles the submission as unanswered and `ask` throws `TerminalError('unanswered: model_error')` or `TerminalError('unanswered: interrupted')` (keeping raw provider details on the telemetry span). If your infrastructure experiences frequent preemptions, raise `settings.retry.maxRetries`.

### 3. Tool guards and cancellation

- `ask` wraps every tool in `options.tools` with `guardTools`: if cancellation already fired before `execute` starts, the tool rejects immediately without issuing any `ctx.rpc`; if cancellation fires _during_ `execute`, the guard awaits `context.abortSignal` before returning so pi records an abort rather than feeding a half-finished error back to the model.
- When `CancelledError` aborts `ctx.stoppable`, `ask` calls `root.abort(context)` and closes the Harness (raced against `ctx.request.attemptCompletedSignal`), marking the turn aborted in SQLite so the next prompt starts cleanly.
- When the attempt ends without cancellation (suspension or shutdown), `ask` stores **nothing** and rejects immediately so the next attempt resumes seamlessly.

### 4. Operational pitfalls to remember

- **`messages()` cannot run in a view:** `SqliteStorage.open` runs its schema migration transaction on open. Use a separate application table + view if your UI needs live mid-turn progress.
- **`agent` only initializes new keys:** Existing keys keep their persisted root config until you call `root.configure(...)`.
- **Disable background compaction:** Set `settings: { compaction: { backgroundTokens: 0 } }` so closing the Harness at the end of `ask` doesn't repeatedly abort background compaction work.
- **Keep `ask` first in `chat`:** A `ctx.db` write before `ask` would intercept an owed cancellation on resume before `root.abort()` can run.

[pi package guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/pi.md) · [pi teller example](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/pi-teller.ts) · [pi adapter source](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/src/pi/index.ts) · [pi tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/test/pi.test.ts)
