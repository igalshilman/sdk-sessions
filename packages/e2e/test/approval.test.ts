// A pi tool that waits for a person's decision through a workflow, against a
// real Restate server: the example's tool (packages/examples/docs/tools-approval.ts)
// awaits the workflow's shared handler `decision` in `ctx.suspendable`; the
// turn suspends, a person decides, and the resumed turn's keyed call gets the
// decision. The same tool awaiting the workflow's `run` instead does not: the
// keyed call made again by the resumed turn is refused, and the model gets
// that failure as the tool's result. The model is scripted (no key).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/agents/pi';
import { approvals, requestApproval } from '../../examples/docs/tools-approval.ts';
import { attach, call, outcomes, query, send, serve, skip, until } from './restate.ts';

/** What the model got as the tool's result, by the key of the turn's object. */
const results = new Map<string, string>();

/** A scripted model: asks for the approval of a transfer, then says what the tool answered. */
function scripted(key: () => string) {
  const faux = fauxProvider({ provider: 'scripted', models: [{ id: 'approver' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = (context) => {
    // Each reply queues the next: every request is answered.
    faux.appendResponses([reply]);
    const last = context.messages.at(-1)!;
    if (last.role !== 'toolResult') {
      return fauxAssistantMessage([fauxToolCall('request_approval', { from: 1, to: 2, amount: 50 })], {
        stopReason: 'toolUse',
      });
    }
    const said = contentText(last.content, '');
    results.set(key(), said);
    return fauxAssistantMessage(fauxText(`The supervisor said: ${said}`));
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

/** A workflow whose `run` waits for the decision, as `approvals.decision` does. */
const approvalsRun = restate.workflow({
  name: 'approvalsRun',
  handlers: {
    run: async (ctx: restate.WorkflowContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});

/** The example's tool, but awaiting `approvalsRun`'s `run` under the same key. */
const requestByRun = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'request_approval',
    description: 'Ask a supervisor to approve a transfer.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (request, { callId }) => {
      const key = `${ctx.request.id}:${callId}`;
      const decision = await ctx.suspendable(() => ctx.rpc(approvalsRun, key, { idempotencyKey: key }).run(request));
      return { output: [{ type: 'text', text: decision }] };
    },
  });

let turnKey = '';
const agentOf = (name: string, tool: (ctx: restate.SessionContext) => ToolRegistration) => {
  const pi = withPi({
    models: scripted(() => turnKey),
    agent: { model: { provider: 'scripted', modelId: 'approver' } },
    tools: (ctx) => [tool(ctx)],
  });
  return restate.sessionObject({
    name,
    handlers: {
      chat: async (ctx: restate.SessionContext, message: string) => {
        turnKey = ctx.key;
        return pi(ctx, ({ ask }) => ask(message));
      },
    },
  });
};

const approver = agentOf('Approver', requestApproval);
const approverByRun = agentOf('ApproverByRun', requestByRun);

/** The key of the workflow `service`'s invocation of `handler` that `id`'s turn made, once it is there. */
async function workflowKeyOf(id: string, service: string, handler: string): Promise<string> {
  let key: string | undefined;
  await until(`the call of ${service}/${handler}`, async () => {
    const rows = await query<{ target_service_key: string }>(
      `SELECT target_service_key FROM sys_invocation WHERE invoked_by_id = '${id}' AND target_service_name = '${service}' AND target_handler_name = '${handler}'`,
    );
    key = rows[0]?.target_service_key;
    return key !== undefined;
  });
  return key!;
}

describe.skipIf(skip)("a pi tool that waits for a person's decision, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([approver, approverByRun, approvals, approvalsRun]));
  });
  afterAll(async () => {
    await close?.();
  });

  it("[U-3] the example's tool awaits the workflow's shared handler: the turn suspends, a person decides, and the resumed turn gets the decision", async () => {
    const id = await send('Approver/a1/chat', 'Move 50 from 1 to 2, with approval');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    const key = await workflowKeyOf(id, 'approvals', 'decision');
    expect((await call(`approvals/${encodeURIComponent(key)}/decide`, 'approved')).status).toBe(200);
    expect(await attach(id)).toMatchObject({ status: 200, body: 'The supervisor said: approved' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(results.get('a1')).toBe('approved');
  });

  it("[A-9][S-28][U-3] the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result", async () => {
    const id = await send('ApproverByRun/r1/chat', 'Move 50 from 1 to 2, with approval');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    const key = await workflowKeyOf(id, 'approvalsRun', 'run');
    expect((await call(`approvalsRun/${encodeURIComponent(key)}/decide`, 'approved')).status).toBe(200);
    const answer = await attach(id);
    expect(answer.status).toBe(200);
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    console.log(`RUN-RESULT ${JSON.stringify(results.get('r1'))} ANSWER ${JSON.stringify(answer.body)}`);
    expect(results.get('r1')).not.toBe('approved');
    expect(results.get('r1')).toMatch(/already invoked/);
  });
});
