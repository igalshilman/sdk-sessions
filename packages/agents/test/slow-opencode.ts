// Test only: a plain session object running OpenCode through @restatedev/agents/opencode (`ask`, `messages`).
import { randomUUID } from 'node:crypto';
import { APICallError, type LanguageModelV3Message } from '@ai-sdk/provider';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { serveIfMain } from '@restatedev/sessions/test/faults';
import { ask, messages, type OpenCodeMessage, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { z } from 'zod';
import { CONTINUE, MODEL, script, scriptedFetch, scriptedPlugin, textOf } from './fakes/opencode.ts';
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

export const slowOpenCodeTool = napper('SlowOpenCodeTool');

function tools(
  ctx: restate.SessionContext,
  toolSeconds = 0,
  workSeconds: number | undefined,
  heeds: boolean,
  readsSignal: boolean,
  how: Napping,
): Plugin.Plugin {
  return {
    id: 'slow.tools',
    async setup(plugin) {
      const transform = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'nap',
          description: NAP,
          input: z.object({ for: z.string() }),
          options: { codemode: false },
          execute: async (input, toolCtx) => {
            // Reading `toolCtx.signal` opts into OpenCode's cooperative stop (5 s grace window).
            const signal = readsSignal ? toolCtx.signal : undefined;
            return {
              content:
                workSeconds !== undefined
                  ? await work(workSeconds, heeds ? signal : undefined, ctx.key)
                  : await napping(
                      ctx,
                      () =>
                        ctx
                          .rpc(slowOpenCodeTool, ctx.key, { idempotencyKey: `${ctx.request.id}:nap:${input.for}` })
                          .nap(toolSeconds),
                      how,
                      signal,
                    ),
            };
          },
        });
      });
      return () => transform.dispose();
    },
  };
}

const INTERRUPTED = /interrupted/i;

function resumesCut(prompt: LanguageModelV3Message[]): string | undefined {
  if (!CONTINUE.test(textOf(prompt.at(-1)!))) return undefined;
  const lastTool = prompt.findLast((m) => m.role === 'tool');
  if (!lastTool || !INTERRUPTED.test(textOf(lastTool))) return undefined;
  const user = prompt.findLast((m) => m.role === 'user' && !CONTINUE.test(textOf(m)));
  return user ? textOf(user) : 'a while';
}

const baseOptions: OpenCodeOptions = {
  config: { default_agent: 'build' },
  fetch: scriptedFetch,
  model: MODEL,
  agent: 'build',
};

export async function answer(
  ctx: restate.SessionContext,
  message: string,
  {
    seconds = slowSeconds(),
    toolSeconds = slowToolSeconds(),
    workSeconds = slowWorkSeconds(),
    heeds = true,
    readsSignal = true,
    response = 'waits',
    fails = false,
    suspends = slowToolSuspends(),
    aroundSeconds,
    partial,
    holds = false,
    again,
    requestId,
    againId,
  }: {
    seconds?: number;
    toolSeconds?: number;
    workSeconds?: number;
    heeds?: boolean;
    readsSignal?: boolean;
    response?: (typeof script)['response'];
    fails?: boolean;
    partial?: string;
    holds?: boolean;
    again?: string;
    requestId?: string;
    againId?: string;
  } & Napping = {},
) {
  script.response = partial === undefined ? response : 'streams';
  script.lead = partial;
  script.reply = async ({ prompt }, signal) => {
    const users = prompt.filter((m) => m.role === 'user').length;
    const last = prompt.at(-1)!;
    const said = await slowAnswer({ text: textOf(last), users, key: ctx.key }, seconds, signal);
    if (fails) {
      throw new APICallError({
        message: FAILS,
        url: 'https://scripted.invalid/v1',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    }
    const round = toolSeconds ?? workSeconds;
    const resumed = round !== undefined ? resumesCut(prompt) : undefined;
    if (last.role === 'user' && (callsTool(textOf(last), round) || resumed !== undefined)) {
      const label = resumed ?? textOf(last);
      return { call: { id: `call_nap_${randomUUID()}`, name: 'nap', input: { for: label } } };
    }
    return { text: said };
  };
  const options: OpenCodeOptions = {
    ...baseOptions,
    plugins: [scriptedPlugin, tools(ctx, toolSeconds, workSeconds, heeds, readsSignal, { suspends, aroundSeconds })],
  };
  const reply = await ask(ctx, options, message, { requestId });
  if (holds) await holdAfterAsk(ctx);
  if (again === undefined) return reply;
  return ask(ctx, options, again, { requestId: againId });
}

function textOfMessage(m: OpenCodeMessage): string {
  if (m.type === 'user' || m.type === 'synthetic') return m.text;
  if (m.type === 'assistant') return m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
  return '';
}

export async function chat(ctx: restate.SessionContext, input: string | Turn) {
  const turn = turnOf(input);
  attempted(ctx.request.id, turn);
  const { text, ...options } = turn;
  return answer(ctx, text, options);
}

export async function history(ctx: restate.SessionContext) {
  return (await messages(ctx, baseOptions))
    .filter((m) => m.type !== 'idle')
    .map((m) => ({ role: m.type, text: textOfMessage(m) }));
}

export const slowOpenCode = restate.sessionObject({
  name: 'SlowOpenCode',
  handlers: {
    chat,
    asked: async () => asked,
    attempts: async () => attempts,
    held: async () => held,
    release: async (_ctx: restate.SessionContext, key: string) => release(key),
    history,
  },
});

serveIfMain(import.meta, [slowOpenCode, slowOpenCodeTool]);
