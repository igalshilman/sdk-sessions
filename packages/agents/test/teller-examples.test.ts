// The handlers of the docs' teller programs (packages/examples/docs/pi-teller.ts
// and langgraph-teller.ts), as they are written there, with scripted models:
// `chatWithId`, whose message carries an id of the caller's.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import type { BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { createModels } from '@earendil-works/pi-ai/models';
import { int, obj } from '@earendil-works/pi-schema';
import { defineTool } from '@earendil-works/pi-durable';
import { withLangGraph } from '@restatedev/agents/langgraph';
import { withPi } from '@restatedev/agents/pi';
import { Teller } from './fakes/langgraph.ts';
import { fakeProvider, teller, textOf } from './fakes/pi.ts';
import { bankDyingIn } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const ORDER = { id: 'order-7', message: 'Please move 4 from 1 to 3' };

/** pi's example's tool, with its idempotency key. */
const piTransfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });

/** LangGraph's example's tool, with its idempotency key: the session's key and the call id. */
const langgraphTransfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      const idempotencyKey = `${ctx.key}:${toolCall.id}`;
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
    const pi = withPi({
      models,
      agent: { model: { provider: 'teller', modelId: 'teller' } },
      tools: (ctx) => [piTransfer(ctx)],
    });
    // As the example's `chatWithId`.
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      pi(ctx, ({ ask }) => ask(message, { requestId: id }));
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
  });
});

/** The teller, counting its requests: the text of each request's last message. */
class CountingTeller extends Teller {
  readonly asked: string[] = [];
  override reply(messages: BaseMessage[]) {
    this.asked.push(messages.at(-1)!.text);
    return super.reply(messages);
  }
}

/** The example's factory, with `model`. */
const langgraphOf = (model: Teller) =>
  withLangGraph({
    app: (ctx, checkpointer) => {
      const tools = [langgraphTransfer(ctx)];
      return new StateGraph(MessagesAnnotation)
        .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
        .addNode('tools', new ToolNode(tools))
        .addEdge('__start__', 'model')
        .addConditionalEdges('model', toolsCondition)
        .addEdge('tools', 'model')
        .compile({ checkpointer });
    },
  });

describe("LangGraph's teller (packages/examples/docs/langgraph-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'langgraph_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const model = new CountingTeller({});
    const langgraph = langgraphOf(model);
    // As the example's `chatWithId`.
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      langgraph(ctx, ({ ask }) => ask(message, { requestId: id }));
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(model.asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
  });
});
