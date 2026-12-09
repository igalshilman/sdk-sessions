import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { ask } from '@restatedev/agents/pi';

const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    run: async () => {},
    decision: async (ctx: restate.WorkflowSharedContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});

const requestApproval = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'request_approval',
    description: 'Ask a supervisor to approve a transfer. Returns "approved" or "rejected: <why>".',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (request, { callId }) => {
      const key = `${ctx.key}:${callId}`;
      const decision = await ctx.suspendable(() => ctx.rpc(approvals, key, { idempotencyKey: key }).decision(request));
      return { output: [{ type: 'text', text: decision }] };
    },
  });

const modelId = process.env.MODEL_ID;
if (!modelId) throw new Error('Set MODEL_ID to an OpenAI model you can use.');

const models = createModels();
models.setProvider(openaiProvider());

const assistant = restate.sessionObject({
  name: 'approval_assistant',
  handlers: {
    chat: (ctx, message: string) =>
      ask(
        ctx,
        {
          models,
          agent: { model: { provider: 'openai', modelId } },
          tools: [requestApproval(ctx)],
          settings: { compaction: { backgroundTokens: 0 } },
        },
        message,
      ),
  },
});

await restate.serve(assistant, approvals);
