/**
 * 09 · pi on a session object
 *
 * An assistant for every wallet: a session object of its own, `assistant`,
 * one per user, that answers with pi-durable, an agent harness that keeps
 * its conversation in storage you give it. Here the storage is the key's
 * database, so the assistant remembers what you said in the last message,
 * and its tool deposits into the user's wallet.
 *
 * `@restatedev/agents/pi` exports plain functions over pi's own storage on
 * `ctx.db`: `ask` runs a turn, `messages` reads the history, and `openStorage`
 * and `spans` let you open pi's Harness directly when you need more.
 *
 * - pi's storage is the key's database. Each pi commit is an SQL transaction
 *   there, stored in order with everything else the handler does.
 * - The message is submitted under the request's id (`ctx.request.id`). A
 *   retried attempt finds the same submission, finished or still running,
 *   instead of asking the model twice. A tool call a crash cut off runs again
 *   if declared `replay: 'safe'`. A model request a crash cut off is requested
 *   again, counted by pi with its model errors against one retry policy (3
 *   retries by default): the fourth failure ends the turn with a TerminalError,
 *   which Restate does not retry (docs/agents/limits.md).
 * - `ask` runs the whole turn inside one `ctx.stoppable` scope, keeping the
 *   attempt alive while the model answers and tools run. The tool's call to the
 *   wallet is awaited in `ctx.suspendable`, pausing that scope so Restate may
 *   suspend the invocation on the call rather than hold the process.
 * - Cancel the invocation (in Restate's UI, say) and `ask` calls pi's
 *   `Conversation.abort()`: the model request or tool in flight stops at once,
 *   pi stores its abort, a deposit in flight is cancelled too (unless the
 *   invocation suspended on it), and the turn ends cancelled. The conversation
 *   keeps the message with no reply, and the next message is answered as usual.
 * - If an invocation is killed mid-turn and never retried, pi finishes that
 *   run when the next message arrives, rerunning its `replay: 'safe'` tool
 *   call under the same call id. So the tool's idempotency key uses the
 *   session's key and the call id (`${ctx.key}:${callId}`), which stay the
 *   same in every invocation, and the money arrives once.
 *
 * `history` reads the conversation through `messages`, which opens a read-only
 * Harness and resumes nothing. It is a handler, not a view (03), since
 * pi-durable's storage runs its migrations transaction as it opens, which a
 * view's read-only database refuses; so it waits while a turn of the same key
 * runs or is suspended.
 *
 *   OPENAI_API_KEY=… node src/09_pi.ts                                                   # and register it (see 01)
 *   curl localhost:8080/assistant/alice/chat --json '"Please put 20 in my wallet"'
 *   curl localhost:8080/wallet/alice/balance                                            # 20 more than before
 *   curl localhost:8080/assistant/alice/chat --json '"How much did you put in?"'          # the same conversation
 *   curl -X POST localhost:8080/assistant/alice/history
 */
import * as restate from '@restatedev/sessions';
import { contentText } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { ask, messages } from '@restatedev/agents/pi';

const balanceOf = async (db: restate.DatabaseReader) =>
  (await db.get<{ balance: number }>('SELECT coalesce(sum(amount), 0) AS balance FROM entries'))?.balance ?? 0;

// The wallet of 08, trimmed to its deposits.
const wallet = restate.sessionObject({
  name: 'wallet',
  schema: [
    'CREATE TABLE entries (amount INTEGER NOT NULL)',
    'ALTER TABLE entries ADD COLUMN note TEXT',
    'ALTER TABLE entries ADD COLUMN id TEXT',
    'CREATE UNIQUE INDEX entries_by_id ON entries (id)',
  ],
  handlers: {
    deposit: async (ctx, { id, amount, note }: { id: string; amount: number; note?: string }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO entries (id, amount, note) VALUES (?, ?, ?)', [
        id,
        amount,
        note ?? null,
      ]);
      return balanceOf(ctx.db);
    },
  },
  views: {
    balance: async (ctx) => balanceOf(ctx.db),
  },
});

/** The assistant's tool: deposits into the user's wallet, through `ctx`. */
const deposit = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'deposit',
    description: "Put an amount of money into the user's wallet.",
    parameters: obj({ amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async ({ amount }, { callId }) => {
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const id = `${ctx.key}:${callId}`;
      // Only a wait on the wallet: the attempt may be suspended on it, rather than kept alive.
      const balance = await ctx.suspendable(() =>
        ctx.rpc(wallet, ctx.key, { idempotencyKey: id }).deposit({ id, amount, note: 'from the assistant' }),
      );
      return { output: [{ type: 'text', text: `deposited ${amount}; the balance is ${balance}` }] };
    },
  });

// The models pi may ask (OpenAI's, with OPENAI_API_KEY).
const models = createModels();
models.setProvider(openaiProvider());

const agent = {
  model: { provider: 'openai', modelId: 'gpt-6-sol' },
  instructions: 'You look after a wallet. Answer briefly.',
};
const pi = (ctx: restate.SessionContext) => ({ models, agent, tools: [deposit(ctx)] });

const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    // Once per invocation: a retry finds this message again, by the request's id.
    chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
    // Read-only: it resumes no work, and asks no model. pi's system prompt and the tools' results are left out.
    history: async (ctx) =>
      (await messages(ctx, pi(ctx))).flatMap((m) => {
        if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
        if (m.role !== 'assistant') return [];
        return m.content.flatMap((c) => {
          if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
          return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
        });
      }),
  },
});

await restate.serve(wallet, assistant);
