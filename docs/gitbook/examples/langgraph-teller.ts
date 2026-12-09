import * as restate from '@restatedev/sessions';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { ask, messages, sessionContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { z } from 'zod';

const books = restate.sessionObject({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO moves VALUES (?, ?, ?, ?)', [
        ctx.request.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return `moved ${move.amount} from account ${move.from} to account ${move.to}`;
    },
  },
  views: {
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
  },
});

const modelId = process.env.MODEL_ID;
if (!modelId) throw new Error('Set MODEL_ID to an OpenAI model you can use.');

const transfer = tool(
  async (move, config) => {
    const ctx = sessionContext(config);
    const callId = config.toolCall?.id;
    if (!callId) throw new restate.TerminalError('Missing toolCall.id');
    const idempotencyKey = `${ctx.key}:${callId}`;
    return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number().int(), to: z.number().int(), amount: z.number().int().min(1) }),
  },
);

const tools = [transfer];
const modelWithTools = new ChatOpenAI({ model: modelId }).bindTools(tools);
const app = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages: thread }, config) => ({
    messages: [await modelWithTools.invoke(thread, config)],
  }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

const teller = restate.sessionObject({
  name: 'langgraph_teller',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, app, message),
    clear: async (ctx, thread = 'main') => {
      await new SqlCheckpointSaver(ctx.db).deleteThread(thread);
    },
  },
  views: {
    history: async (ctx) =>
      (await messages(ctx.db)).flatMap((m) => {
        if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
        if (!AIMessage.isInstance(m)) return [];
        const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
        if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
        return rows;
      }),
  },
});

await restate.serve(teller, books);
