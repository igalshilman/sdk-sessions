/**
 * A turn and its Stop button: `chat` takes a turn and records it, under its
 * invocation id, in a table of its own; the view `turns` lists the turns while
 * one runs, and the view `stop` cancels a turn of this key that has no answer
 * yet. docs/agents/turns.md.
 *
 *   OPENAI_API_KEY=… node docs/turns-stop.ts
 *   curl localhost:8080/assistant/alice/chat/send --json '"Write a long poem"'   # Restate answers with the invocation's id
 *   curl localhost:8080/assistant/alice/turns                                     # beside the turn: its id and message
 *   curl localhost:8080/assistant/alice/stop --json '"inv_…"'                     # that id: the turn ends cancelled
 */
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { withPi } from '@restatedev/agents/pi';

const models = createModels();
models.setProvider(openaiProvider());
const pi = withPi({ models, agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } } });

// #region object
const assistant = restate.sessionObject({
  name: 'assistant',
  schema: ['CREATE TABLE turns (id TEXT PRIMARY KEY, message TEXT NOT NULL, answer TEXT)'],
  handlers: {
    chat: async (ctx, message: string) => {
      // Under the invocation id, the same on every attempt: a retry finds the row, and a view sees it at once.
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id, message) VALUES (?, ?)', [ctx.request.id, message]);
      const answer = await pi(ctx, ({ ask }) => ask(message));
      await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.request.id]);
      return answer;
    },
  },
  views: {
    // A view runs beside the turn; a handler (pi's `messages()` is read in one) waits for it.
    turns: (ctx) => ctx.db.query('SELECT id, message, answer FROM turns ORDER BY rowid'),
    // Only a turn of this key that has no answer yet: not any invocation id a caller names.
    stop: async (ctx, id: string) => {
      const open = await ctx.db.get('SELECT 1 FROM turns WHERE id = ? AND answer IS NULL', [id]);
      if (open === undefined) throw new restate.TerminalError(`no turn ${id} without an answer here`);
      ctx.cancel(id);
    },
  },
});
// #endregion

await restate.serve(assistant);
