// Test only: a plain session object running pi natively through @restatedev/agents/pi
// (`ask`, `messages`, `openStorage`), whose model takes SLOW_SECONDS (default 75) to answer.
// With NO_KEEPALIVE=1 (opened by hand without `ctx.stoppable`), Restate shuts the attempt
// down mid-request and runs it again from the start.
import * as restate from '@restatedev/sessions';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { serveIfMain } from '@restatedev/sessions/test/faults';
import { ask, messages, openStorage } from '@restatedev/agents/pi';
import { callTools, say, textOf, unavailable } from './fakes/pi.ts';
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

/** Whether the turn runs inside `ask`'s `ctx.stoppable`. */
const keepsAlive = () => process.env.NO_KEEPALIVE !== '1';

function slowModels(seconds: number, toolSeconds: number | undefined, naps = 1, key?: string, fails = false): Models {
  const faux = fauxProvider({ provider: 'slow', models: [{ id: 'slow' }, { id: 'brisk' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context, options, _state, model) => {
    faux.appendResponses([reply]);
    try {
      const text = textOf(context.messages.at(-1)!.content);
      const users = context.messages.filter((m) => m.role === 'user').length;
      const said = await slowAnswer({ text, users, key }, seconds, options?.signal);
      if (fails) return unavailable(FAILS);
      const last = context.messages.at(-1)!;
      return last.role === 'user' && callsTool(text, toolSeconds)
        ? callTools(Array.from({ length: naps }, () => ['nap', {}]))
        : say(model.id === 'slow' ? said : `${model.id}: ${said}`);
    } catch {
      return say('');
    }
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

export const slowTool = napper('SlowTool');

function napTool(
  ctx: restate.SessionContext,
  toolSeconds = 0,
  workSeconds: number | undefined,
  heeds: boolean,
  how: Napping,
) {
  return defineTool({
    name: 'nap',
    description: NAP,
    parameters: obj({}),
    replay: 'safe',
    execute: async (_args, { callId }, context) => {
      if (workSeconds !== undefined) {
        const worked = await work(workSeconds, heeds ? context.abortSignal : undefined, ctx.key);
        return { output: [{ type: 'text', text: worked }] };
      }
      const idempotencyKey = `${ctx.key}:${callId}`;
      const call = () => ctx.rpc(slowTool, ctx.key, { idempotencyKey }).nap(toolSeconds);
      const napped = await napping(ctx, call, how, context.abortSignal);
      return { output: [{ type: 'text', text: napped }] };
    },
  });
}

async function configureRoot(
  ctx: restate.SessionContext,
  models: Models,
  agent: { model: { provider: string; modelId: string } },
) {
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    await (await harness.root(BACKGROUND_CONTEXT)).configure(agent, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

export async function answer(
  ctx: restate.SessionContext,
  message: string,
  {
    seconds = slowSeconds(),
    toolSeconds = slowToolSeconds(),
    workSeconds = slowWorkSeconds(),
    heeds = true,
    keepAlive = keepsAlive(),
    naps = 1,
    fails = false,
    suspends = slowToolSuspends(),
    aroundSeconds,
    holds = false,
    model = 'slow',
    configures = false,
    again,
    requestId,
    againId,
  }: {
    seconds?: number;
    toolSeconds?: number;
    workSeconds?: number;
    heeds?: boolean;
    keepAlive?: boolean;
    naps?: number;
    fails?: boolean;
    holds?: boolean;
    model?: 'slow' | 'brisk';
    configures?: boolean;
    again?: string;
    requestId?: string;
    againId?: string;
  } & Napping = {},
) {
  const models = slowModels(seconds, toolSeconds ?? workSeconds, naps, ctx.key, fails);
  const tools = [napTool(ctx, toolSeconds, workSeconds, heeds, { suspends, aroundSeconds })];
  const agent = { model: { provider: 'slow', modelId: model } };
  if (keepAlive) {
    if (configures) await configureRoot(ctx, models, agent);
    const options = { models, agent, tools };
    const answered = await ask(ctx, options, message, { requestId });
    if (holds) await holdAfterAsk(ctx);
    if (again === undefined) return answered;
    return ask(ctx, options, again, { requestId: againId });
  }
  // Without keep-alive: opened by hand outside `ctx.stoppable`.
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'slow', tools }));
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { models, registry, settings: { restartLimit: Infinity } },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, { agent });
    const submission = await root.submit(
      { type: 'input', content: message, requestId: ctx.request.id },
      BACKGROUND_CONTEXT,
    );
    const { status, reason } = await submission.wait(BACKGROUND_CONTEXT);
    if (status !== 'done') throw new restate.TerminalError(`unanswered: ${reason ?? status}`);
    const { messages: said } = await root.context(BACKGROUND_CONTEXT);
    return textOf(said.at(-1)!.content);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

const emptyModels = createModels();

export async function chat(ctx: restate.SessionContext, input: string | Turn) {
  const turn = turnOf(input);
  attempted(ctx.request.id, turn);
  const { text, ...options } = turn;
  return answer(ctx, text, options);
}

export const history = async (ctx: restate.SessionContext) =>
  (await messages(ctx, { models: emptyModels })).flatMap((m) =>
    m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult'
      ? [{ role: m.role === 'toolResult' ? 'tool' : m.role, text: contentText(m.content, '') }]
      : [],
  );

export const slow = restate.sessionObject({
  name: 'Slow',
  handlers: {
    chat,
    asked: async () => asked,
    attempts: async () => attempts,
    held: async () => held,
    release: async (_ctx: restate.SessionContext, key: string) => release(key),
    history,
    twice: async (ctx: restate.SessionContext) => {
      const tool = ctx.rpc(slowTool, ctx.key, { idempotencyKey: `${ctx.request.id}:twice` });
      return [await tool.nap(0.2), await tool.nap(0.4)];
    },
  },
});

serveIfMain(import.meta, [slow, slowTool]);
