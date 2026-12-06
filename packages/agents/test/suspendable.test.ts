// A tool that awaits its call of Restate's in `ctx.suspendable`, offline, on
// the slow services' scripted models (test/slow.ts, test/slow-langgraph.ts).
import type * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer as pi, slow } from './slow.ts';
import { answer as langgraph, slowLangGraph } from './slow-langgraph.ts';
import { answer as opencode, slowOpenCode } from './slow-opencode.ts';
import { asked, type Napping } from './fakes/slow.ts';
import { type Call, objectOf, until } from './attempt.ts';

type Answer = (
  ctx: restate.SessionContext,
  message: string,
  options: { seconds: number; toolSeconds: number; naps?: number } & Napping,
) => Promise<string>;

function napper() {
  const calls: { call: Call; attempt: number; answer: () => void; fail: (error: Error) => void }[] = [];
  return {
    calls,
    route: (call: Call, attempt: number) =>
      new Promise<unknown>((resolve, reject) => {
        calls.push({ call, attempt, answer: () => resolve(`Napped ${String(call.parameter)} s`), fail: reject });
      }),
  };
}

const worked = (from: number) => asked.slice(from).filter((r) => r.text === '(work)');
const requests = (from: number) => asked.slice(from).filter((r) => r.text !== '(work)');

const resuming: [string, { readonly name: string }, Answer][] = [
  ['pi', slow, pi],
  ['LangGraph', slowLangGraph, langgraph],
];

describe.each(resuming)('%s, a tool awaiting its call in ctx.suspendable', (name, object, answer) => {
  const ids = (forPi: string, forLangGraph: string) => (name === 'pi' ? forPi : forLangGraph);

  it(`${ids('[U-1][U-2]', '[U-2][U-4]')} keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice`, async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(object, nap.route);
    const run = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    nap.calls[0]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(requests(from)).toHaveLength(2);
  }, 20_000);

  it('[U-2][U-7] keeps its own work alive before the call and after it', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(object, nap.route);
    const run = o.run('inv1', (ctx) =>
      answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true, aroundSeconds: 0.3 }),
    );
    await until(() => worked(from).length === 1, 'the work before');
    expect(o.open()).toBe(1);
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    nap.calls[0]!.answer();
    await until(() => worked(from).length === 2, 'the work after');
    expect(o.open()).toBe(1);
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(worked(from).map((w) => w.how)).toEqual(['answered', 'answered']);
  }, 20_000);

  it(`${ids('[U-2][U-3][A-16]', '[U-2][U-5][T-23][A-22]')} cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers`, async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(object, nap.route);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    first.kill();
    nap.calls[0]!.fail(new Error('the attempt ended'));
    const retried = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 2, 'the retried tool’s call');
    expect(nap.calls[1]!.attempt).toBe(2);
    expect(nap.calls[1]!.call.idempotencyKey).toBe(nap.calls[0]!.call.idempotencyKey);
    nap.calls[1]!.answer();
    expect(await retried.result).toMatch(/^Answered after 0.05 s/);
    expect(requests(from)).toHaveLength(2);
  }, 20_000);
});

describe('pi, a tool awaiting its call in ctx.suspendable beside another tool at work', () => {
  it('[U-2] the attempt is kept alive by the other tool', async () => {
    const nap = napper();
    const o = objectOf(slow, nap.route);
    const run = o.run('inv1', (ctx) =>
      pi(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true, aroundSeconds: 0.5, naps: 2 }),
    );
    await until(() => nap.calls.length === 2, 'both tools’ calls');
    expect(o.open()).toBe(0);
    nap.calls[0]!.answer();
    await until(() => o.open() > 0, 'the one tool’s work after its call', 1_000);
    expect(o.open()).toBe(1);
    nap.calls[1]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
  }, 20_000);
});

describe('OpenCode, a tool awaiting its call in ctx.suspendable', () => {
  it('[U-9] pauses the turn scope while the call is pending, and answers when the call returns', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(slowOpenCode, nap.route);
    const run = o.run('inv1', (ctx) => opencode(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    nap.calls[0]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(requests(from)).toHaveLength(2);
  }, 30_000);

  it('[U-9][U-10][A-53] cut off mid-call and retried: OpenCode asks the model again, the tool reaches the same key, and answers', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(slowOpenCode, nap.route);
    const first = o.run('inv1', (ctx) => opencode(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    first.kill();
    nap.calls[0]!.fail(new Error('the attempt ended'));
    const retried = o.run('inv1', (ctx) => opencode(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 2, 'the retried tool’s call');
    expect(nap.calls[1]!.attempt).toBe(2);
    expect(nap.calls[1]!.call.idempotencyKey).toBe(nap.calls[0]!.call.idempotencyKey);
    nap.calls[1]!.answer();
    expect(await retried.result).toMatch(/^Answered after 0.05 s/);
    // Extra model request after restart: initial call, resumed re-call, final answer.
    expect(requests(from)).toHaveLength(3);
  }, 30_000);
});
