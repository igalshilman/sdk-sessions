// The handlers of the docs' teller programs (packages/examples/docs/pi-teller.ts
// and langgraph-teller.ts), as they are written there, with scripted models.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { createModels } from '@earendil-works/pi-ai/models';
import { int, obj } from '@earendil-works/pi-schema';
import { defineTool } from '@earendil-works/pi-durable';
import { ask, messages, sessionContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import {
  ask as ocAsk,
  messages as ocMessages,
  type OpenCodeMessage,
  type OpenCodeOptions,
} from '@restatedev/agents/opencode';
import type { Plugin } from '@opencode/plugin';
import { ask as piAsk, messages as piMessages } from '@restatedev/agents/pi';
import { Teller } from './fakes/langgraph.ts';
import {
  MODEL as OC_MODEL,
  script as ocScript,
  scriptedFetch,
  scriptedPlugin,
  teller as ocTeller,
} from './fakes/opencode.ts';
import { fakeProvider, teller, textOf } from './fakes/pi.ts';
import { bankDyingIn } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const ORDER = { id: 'order-7', message: 'Please move 4 from 1 to 3' };

const piTransfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.key}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });

const langgraphTransfer = tool(
  async (move, config) => {
    const ctx = sessionContext(config);
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
  },
);

describe("pi's teller (packages/examples/docs/pi-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'pi_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const asked: string[] = [];
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) => {
        asked.push(textOf(context.messages.at(-1)!.content));
        return teller(context);
      }),
    );
    const pi = (ctx: restate.SessionContext) => ({
      models,
      agent: { model: { provider: 'teller', modelId: 'teller' } },
      tools: [piTransfer(ctx)],
    });
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      piAsk(ctx, pi(ctx), message, { requestId: id });
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
    const stored = await object.run('read', (ctx) => piMessages(ctx, pi(ctx))).result;
    expect(stored.filter((m) => m.role === 'user' || m.role === 'assistant').length).toBeGreaterThanOrEqual(2);
  });
});

class CountingTeller extends Teller {
  readonly asked: string[] = [];
  override reply(thread: BaseMessage[]) {
    this.asked.push(thread.at(-1)!.text);
    return super.reply(thread);
  }
}

class QuietTeller extends CountingTeller {
  override reply(thread: BaseMessage[]) {
    const reply = super.reply(thread);
    return reply.tool_calls?.length ? new AIMessage({ content: '', tool_calls: reply.tool_calls }) : reply;
  }
}

const appOf = (model: Teller) => {
  const tools = [langgraphTransfer];
  const bound = model.bindTools(tools);
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages: thread }) => ({ messages: [await bound.invoke(thread)] }))
    .addNode('tools', new ToolNode(tools))
    .addEdge('__start__', 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model')
    .compile({ checkpointer: new SqlCheckpointSaver() });
};

const history = async (ctx: restate.ViewContext) =>
  (await messages(ctx.db)).flatMap((m) => {
    if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
    if (!AIMessage.isInstance(m)) return [];
    const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
    if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
    return rows;
  });

describe("LangGraph's teller (packages/examples/docs/langgraph-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'langgraph_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const model = new CountingTeller({});
    const app = appOf(model);
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      ask(ctx, app, message, { requestId: id });
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(model.asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
    expect(await object.read(history)).toEqual([
      { role: 'user', text: 'Please move 4 from 1 to 3' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 4' },
    ]);
  });

  it('history: a row per tool call where the model said nothing, no empty rows, and no tool results', async () => {
    const app = appOf(new QuietTeller({}));
    const { object } = bankDyingIn(bank, []);
    await object.run('inv1', (ctx) => ask(ctx, app, 'Please move 5 from 1 to 2')).result;
    const kept = await object.read(async (ctx) => (await messages(ctx.db)).map((m) => [m.getType(), m.text]));
    expect(kept).toEqual([
      ['human', 'Please move 5 from 1 to 2'],
      ['ai', ''],
      ['tool', 'moved 5'],
      ['ai', 'Done: moved 5'],
    ]);
    expect(await object.read(history)).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
    ]);
  });

  it('history: empty on a key never written', async () => {
    const { object } = bankDyingIn(bank, []);
    expect(await object.read(history)).toEqual([]);
  });
});

describe("LangGraph's basic example (packages/examples/basic/langgraph.ts)", () => {
  const bank = restate.sessionObject({ name: 'langgraph_basic', handlers: {} });

  it('history: the user and assistant messages with their text and a row per tool call, no empty rows, after two turns', async () => {
    const app = appOf(new QuietTeller({}));
    const { object } = bankDyingIn(bank, []);
    await object.run('inv1', (ctx) => ask(ctx, app, 'Please move 5 from 1 to 2')).result;
    await object.run('inv2', (ctx) => ask(ctx, app, 'Hello')).result;
    expect(await object.read(history)).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
      { role: 'user', text: 'Hello' },
      { role: 'assistant', text: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.' },
    ]);
  });
});

function opencodeTransferPlugin(ctx: restate.SessionContext): Plugin.Plugin {
  return {
    id: 'teller.tools',
    async setup(plugin) {
      const reg = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'transfer',
          description: 'Move an amount of money from one account to another.',
          input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
          options: { codemode: false },
          execute: async (move) => {
            const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
            const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
            return { content: moved };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

function opencodeHistoryRows(all: OpenCodeMessage[]) {
  return all.flatMap((m) => {
    if (m.type === 'user') return [{ role: 'user', text: m.text }];
    if (m.type !== 'assistant') return [];
    const text = m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
    const rows = m.content.flatMap((part) => (part.type === 'tool' ? [{ role: 'tool call', text: part.name }] : []));
    if (text !== '') rows.unshift({ role: 'assistant', text });
    return rows;
  });
}

describe("OpenCode's teller (packages/examples/docs/opencode-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'opencode_teller', handlers: {} });
  const options: OpenCodeOptions = {
    config: { default_agent: 'build' },
    model: OC_MODEL,
    agent: 'build',
    fetch: scriptedFetch,
    plugins: (ctx) => [scriptedPlugin, opencodeTransferPlugin(ctx)],
  };

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    ocScript.requests.length = 0;
    ocScript.response = 'streams';
    ocScript.lead = undefined;
    ocScript.reply = ocTeller;
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => ocAsk(ctx, options, ORDER.message, { requestId: ORDER.id })).result;
    const requestsAfterFirst = ocScript.requests.length;
    const second = await object.run('inv2', (ctx) => ocAsk(ctx, options, ORDER.message, { requestId: ORDER.id }))
      .result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(ocScript.requests.length).toBe(requestsAfterFirst);
    expect(calls).toHaveLength(1);
    const stored = await object.run('read', (ctx) => ocMessages(ctx, options)).result;
    expect(opencodeHistoryRows(stored)).toEqual([
      { role: 'user', text: 'Please move 4 from 1 to 3' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 4' },
    ]);
  }, 30_000);
});
