// Test only: a plain session object running LangGraph natively through
// @restatedev/agents/langgraph (`ask`, `messages`, `sessionContext`,
// `SqlCheckpointSaver`), shaped as examples/basic/langgraph.ts. Its graph is
// compiled once at module scope. Its model takes SLOW_SECONDS (default 75) to
// answer: one model request a turn, or with SLOW_TOOL_SECONDS /
// SLOW_WORK_SECONDS a tool round when the message contains "First".
import { createHash } from 'node:crypto';
import * as restate from '@restatedev/sessions';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { serveIfMain } from '@restatedev/sessions/test/faults';
import { ask, messages, sessionContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import {
  asked,
  attempted,
  attempts,
  callsTool,
  FAILS,
  held,
  holdAfterAsk,
  NAP,
  napper,
  type Napping,
  napping,
  release,
  slowAnswer,
  slowSeconds,
  slowToolSeconds,
  slowToolSuspends,
  slowWorkSeconds,
  type Turn,
  turnOf,
  work,
} from './fakes/slow.ts';

class SlowModel extends BaseChatModel {
  readonly #seconds: number;
  readonly #toolSeconds: number | undefined;
  readonly #naps: number;
  readonly #key: string | undefined;
  readonly #fails: boolean;
  readonly #refuses: number | undefined;

  constructor(
    seconds: number,
    toolSeconds: number | undefined,
    naps = 1,
    key?: string,
    fails = false,
    refuses?: number,
  ) {
    super({});
    this.#seconds = seconds;
    this.#toolSeconds = toolSeconds;
    this.#naps = naps;
    this.#key = key;
    this.#fails = fails;
    this.#refuses = refuses;
  }

  override _llmType() {
    return 'slow';
  }

  override getLsParams(options: this['ParsedCallOptions']): ReturnType<BaseChatModel['getLsParams']> {
    return { ...super.getLsParams(options), ls_provider: 'slow', ls_model_name: 'slow' };
  }

  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(thread: BaseMessage[], options: this['ParsedCallOptions']): Promise<ChatResult> {
    const users = thread.filter((m) => m.getType() === 'human').length;
    const last = thread.at(-1)!;
    const text = await slowAnswer({ text: last.text, users, key: this.#key }, this.#seconds, options.signal);
    if (this.#refuses !== undefined) throw Object.assign(new Error(FAILS), { status: this.#refuses });
    if (this.#fails) throw new Error(FAILS);
    const request = JSON.stringify(thread.map((m) => [m.getType(), m.text]));
    const id = `call_nap_${createHash('sha256').update(request).digest('hex').slice(0, 12)}`;
    const message =
      last.getType() === 'human' && callsTool(last.text, this.#toolSeconds)
        ? new AIMessage({
            content: '',
            tool_calls: Array.from({ length: this.#naps }, (_, i) => ({
              id: i === 0 ? id : `${id}_${i}`,
              name: 'nap',
              args: {},
            })),
          })
        : new AIMessage(text);
    return { generations: [{ text: message.text, message }] };
  }
}

export const slowLangGraphTool = napper('SlowLangGraphTool');

interface RunOptions {
  model: SlowModel;
  toolSeconds: number;
  workSeconds: number | undefined;
  heeds: boolean;
  how: Napping;
}

const runs = new WeakMap<restate.SessionRequest, RunOptions>();

const nap = tool(
  async (_input, config) => {
    const ctx = sessionContext(config);
    const { toolSeconds, workSeconds, heeds, how } = runs.get(ctx.request)!;
    if (workSeconds !== undefined) return work(workSeconds, heeds ? config.signal : undefined, ctx.key);
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    return napping(
      ctx,
      () => ctx.rpc(slowLangGraphTool, ctx.key, { idempotencyKey }).nap(toolSeconds),
      how,
      config.signal,
    );
  },
  { name: 'nap', description: NAP, schema: z.object({}) },
);

const tools = [nap];
const app = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages: thread }, config) => ({
    messages: [await runs.get(sessionContext(config).request)!.model.bindTools(tools).invoke(thread)],
  }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

export async function answer(
  ctx: restate.SessionContext,
  message: string,
  {
    seconds = slowSeconds(),
    toolSeconds = slowToolSeconds(),
    workSeconds = slowWorkSeconds(),
    naps = 1,
    heeds = true,
    fails = false,
    refuses,
    suspends = slowToolSuspends(),
    aroundSeconds,
    holds = false,
    again,
    requestId,
    againId,
  }: {
    seconds?: number;
    toolSeconds?: number;
    workSeconds?: number;
    naps?: number;
    heeds?: boolean;
    fails?: boolean;
    refuses?: number;
    holds?: boolean;
    again?: string;
    requestId?: string;
    againId?: string;
  } & Napping = {},
) {
  runs.set(ctx.request, {
    model: new SlowModel(seconds, toolSeconds ?? workSeconds, naps, ctx.key, fails, refuses),
    toolSeconds: toolSeconds ?? 0,
    workSeconds,
    heeds,
    how: { suspends, aroundSeconds },
  });
  const reply = await ask(ctx, app, message, { requestId });
  if (holds) await holdAfterAsk(ctx);
  if (again === undefined) return reply;
  return ask(ctx, app, again, { requestId: againId });
}

const roles: Record<string, string> = { human: 'user', ai: 'assistant', tool: 'tool' };

export async function chat(ctx: restate.SessionContext, input: string | Turn) {
  const turn = turnOf(input);
  attempted(ctx.request.id, turn);
  const { text, ...options } = turn;
  return answer(ctx, text, options);
}

export const history = async (ctx: restate.ViewContext) =>
  (await messages(ctx.db)).map((m) => ({ role: roles[m.getType()] ?? m.getType(), text: m.text }));

export const slowLangGraph = restate.sessionObject({
  name: 'SlowLangGraph',
  handlers: {
    chat,
    asked: async () => asked,
    attempts: async () => attempts,
    held: async () => held,
    release: async (_ctx: restate.SessionContext, key: string) => release(key),
  },
  views: {
    history,
  },
});

serveIfMain(import.meta, [slowLangGraph, slowLangGraphTool]);
