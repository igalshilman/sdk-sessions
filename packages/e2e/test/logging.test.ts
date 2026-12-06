// What `@restatedev/sessions` logs of an attempt against a real Restate
// server, through the endpoint's logger: a handler's retryable failure, with
// the invocation it belongs to, and never the input; and nothing for an
// attempt that suspends, whether the handler waits in `ctx.suspendable`
// itself or a tool does, a pi tool through `withPi` or a LangGraph tool
// through `withLangGraph`.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/agents/pi';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { withLangGraph } from '@restatedev/agents/langgraph';
import {
  attach,
  call,
  causes,
  held,
  inactivityMs,
  invocationOf,
  outcomes,
  resolveAwakeable,
  send,
  serve,
  skip,
  until,
} from './restate.ts';

/** The package's lines: level, invocation id and message. */
const lines: { level: string; invocationId?: string; message: string }[] = [];
const logger: restate.LoggerTransport = (meta, message) => {
  const text = String(message);
  if (text.startsWith('@restatedev/sessions:')) {
    lines.push({ level: meta.level, invocationId: meta.context?.invocationId, message: text });
  }
};

/** A call the test answers: the callee waits on an awakeable registered in `held`. */
const wait = (ctx: restate.SessionContext, idempotencyKey: string) =>
  ctx.rpc<string>({ service: 'LoggedHeld', key: ctx.key, handler: 'wait', input: null, idempotencyKey });

/** A scripted model: a tool round (`wait`) for the user's message, then the tool's result, said back. */
function scripted() {
  const faux = fauxProvider({ provider: 'logged', models: [{ id: 'logged' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = (context) => {
    // Each reply queues the next: every request is answered.
    faux.appendResponses([reply]);
    const last = context.messages.at(-1)!;
    return last.role === 'toolResult'
      ? fauxAssistantMessage(fauxText(`Done: ${contentText(last.content, '')}`))
      : fauxAssistantMessage([fauxToolCall('wait', {})], { stopReason: 'toolUse' });
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

/** pi with the tool `wait`, which awaits the call the test answers in `ctx.suspendable`. */
const pi = withPi({
  models: scripted(),
  agent: { model: { provider: 'logged', modelId: 'logged' } },
  tools: (ctx) => [
    defineTool({
      name: 'wait',
      description: 'Waits for an answer.',
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, { callId }) => {
        const answer = await ctx.suspendable(() => wait(ctx, `${ctx.request.id}:${callId}`));
        return { output: [{ type: 'text' as const, text: answer }] };
      },
    }),
  ],
});

/** A scripted LangChain model: a tool round (`wait`) for the user's message, then the tool's result, said back. */
class Scripted extends BaseChatModel {
  override _llmType() {
    return 'logged';
  }

  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const last = messages.at(-1)!;
    const reply =
      last.getType() === 'tool'
        ? new AIMessage(`Done: ${last.text}`)
        : new AIMessage({ content: '', tool_calls: [{ id: 'call_wait', name: 'wait', args: {} }] });
    return { generations: [{ text: reply.text, message: reply }] };
  }
}

/** LangGraph with the tool `wait`, which awaits the call the test answers in `ctx.suspendable`. */
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const tools = [
      tool(async (_args, { toolCall }) => ctx.suspendable(() => wait(ctx, `${ctx.request.id}:${toolCall!.id}`)), {
        name: 'wait',
        description: 'Waits for an answer.',
        schema: z.object({}),
      }),
    ];
    const model = new Scripted({});
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});

const logged = restate.sessionObject({
  name: 'Logged',
  handlers: {
    /** Fails its first attempt, then answers. */
    flaky: async (ctx: restate.SessionContext, _secret: string) => {
      if (ctx.request.attempt === 1) throw new Error('boom');
      return ctx.request.attempt;
    },
    /** Awaits the call the test answers in `ctx.suspendable`, inside `ctx.working`: suspends, then answers. */
    suspends: async (ctx: restate.SessionContext) => {
      const answer = await ctx.working(() => ctx.suspendable(() => wait(ctx, `${ctx.request.id}/wait`)));
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** As `suspends`, but the first attempt throws an error of its own when the call rejects at the suspension. */
    suspendsThenThrows: async (ctx: restate.SessionContext) => {
      try {
        const answer = await ctx.working(() => ctx.suspendable(() => wait(ctx, `${ctx.request.id}/wait`)));
        return `${answer} on attempt ${ctx.request.attempt}`;
      } catch {
        throw new Error('the call rejected');
      }
    },
    /** Waits on a timer, with no scope open, longer than the inactivity timeout, on its first two attempts. */
    waitsUnkept: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt <= 2) await sleep(inactivityMs() * 1.5);
      return `attempt ${ctx.request.attempt}`;
    },
    /** A pi turn whose tool awaits the call the test answers in `ctx.suspendable`: suspends, then answers. */
    chat: async (ctx: restate.SessionContext, message: string) => pi(ctx, ({ ask }) => ask(message)),
    /** A LangGraph turn whose tool awaits the call the test answers in `ctx.suspendable`: suspends, then answers. */
    graph: async (ctx: restate.SessionContext, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
  },
});

const loggedHeld = restate.object({
  name: 'LoggedHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`LoggedHeld/${ctx.key}`, id);
      return promise;
    },
  },
});

describe.skipIf(skip)('what the package logs of an attempt, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([logged, loggedHeld], { logger }));
  });
  afterAll(async () => {
    await close?.();
  });

  it('an attempt that fails and is retried: one warning with its invocation and the error, without the input', async () => {
    expect((await call('Logged/a/flaky', 'input-sentinel')).body).toBe(2);
    const id = await invocationOf('Logged', 'a', 'flaky');
    expect(lines.filter((l) => l.invocationId === id)).toEqual([
      {
        level: 'warn',
        invocationId: id,
        message: '@restatedev/sessions: the handler failed, and Restate retries it: Error: boom',
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('input-sentinel');
  });

  it('[S-13] an attempt that suspends in ctx.suspendable: no line; the next attempt answers', async () => {
    const id = await send('Logged/s1/suspends');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await resolveAwakeable(held.get('LoggedHeld/s1')!, 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(lines.filter((l) => l.invocationId === id)).toEqual([]);
  });

  it('[S-13] an attempt that suspends, and whose function then throws an error of its own: no line; the next attempt answers', async () => {
    const id = await send('Logged/s2/suspendsThenThrows');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await resolveAwakeable(held.get('LoggedHeld/s2')!, 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(lines.filter((l) => l.invocationId === id)).toEqual([]);
  });

  it('[S-11][S-13] an attempt that waits with nothing keeping it alive: Restate restarts it at its inactivity timeout, the next waits again, and no line is logged', async () => {
    const id = await send('Logged/w1/waitsUnkept');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'attempt 3' });
    expect(await outcomes(id)).toEqual(['restarted', 'restarted', 'returned']);
    expect((await causes(id)).map((c) => (c as { kind: string }).kind)).toEqual(['first', 'restart', 'restart']);
    // The functions of the first two attempts return after their end: nothing of theirs is logged either.
    await sleep(inactivityMs());
    expect(lines.filter((l) => l.invocationId === id)).toEqual([]);
  });

  it("[S-13] a pi turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers", async () => {
    const id = await send('Logged/p1/chat', 'Wait for it');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await resolveAwakeable(held.get('LoggedHeld/p1')!, 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'Done: paid' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(lines.filter((l) => l.invocationId === id)).toEqual([]);
  });

  it("[S-13] a LangGraph turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers", async () => {
    const id = await send('Logged/g1/graph', 'Wait for it');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await resolveAwakeable(held.get('LoggedHeld/g1')!, 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'Done: paid' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(lines.filter((l) => l.invocationId === id)).toEqual([]);
  });
});
