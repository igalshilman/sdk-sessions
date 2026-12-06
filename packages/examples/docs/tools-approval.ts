/**
 * A tool that waits for a person's decision: the tool `request_approval` calls
 * `decision` on a workflow `approvals` keyed by the tool call, in
 * `ctx.suspendable`, so the turn suspends until a person decides with `decide`.
 * The resumed turn makes the same keyed call and gets the decision. Not `run`:
 * a workflow's `run` cannot be awaited again under its key. docs/agents/tools.md.
 *
 *   # Restate's UI shows each approval that waits as an invocation of approvals/<key>/decision, the request its input.
 *   curl localhost:8080/approvals/<key>/decide --json '"approved"'
 */
import * as restate from '@restatedev/sessions';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';

// #region approvals
export const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    // A workflow declares a `run`; this one is never invoked.
    run: async () => {},
    // Waits for the decision. A shared handler: a call made again with the same key gets the same answer.
    decision: async (ctx: restate.WorkflowSharedContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    // A person decides: "approved", or "rejected: <why>".
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});
// #endregion

// #region tool
export const requestApproval = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'request_approval',
    description: 'Ask a supervisor to approve a transfer. Returns "approved" or "rejected: <why>".',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (request, { callId }) => {
      // One approval per tool call: the same key on every attempt, as the workflow's key and the call's.
      const key = `${ctx.request.id}:${callId}`;
      const decision = await ctx.suspendable(() => ctx.rpc(approvals, key, { idempotencyKey: key }).decision(request));
      return { output: [{ type: 'text', text: decision }] };
    },
  });
// #endregion
