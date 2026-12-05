// A tool that awaits its call of Restate's in `ctx.suspendable`, offline, on
// the slow service's scripted model (test/slow.ts). The tool's scope is the
// one the call is made inside, so it stops counting while the call is
// pending: the attempt keeps nothing alive, and Restate may suspend it. Work
// of the tool's own before and after the call counts, and so does another
// tool at work beside it. A turn cut off mid-call runs the tool again with the
// same call id, whose call reaches the same invocation.
import { describe, expect, it } from 'vitest';
import { answer, slow } from './slow.ts';
import { asked } from './fakes/slow.ts';
import { type Call, objectOf, until } from './attempt.ts';

/** The tool's calls of `<Object>Tool.nap`, which a test answers or fails, each as it was made and by which attempt. */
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

/** The runs of the tool's own work since `from`. */
const worked = (from: number) => asked.slice(from).filter((r) => r.text === '(work)');

/** The model's requests since `from`. */
const requests = (from: number) => asked.slice(from).filter((r) => r.text !== '(work)');

describe('pi, a tool awaiting its call in ctx.suspendable', () => {
  it('[U-1][U-2] keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(slow, nap.route);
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
    const o = objectOf(slow, nap.route);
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

  it('[U-2] beside another tool at work: the attempt is kept alive by that one', async () => {
    const nap = napper();
    const o = objectOf(slow, nap.route);
    const run = o.run('inv1', (ctx) =>
      answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true, aroundSeconds: 0.5, naps: 2 }),
    );
    await until(() => nap.calls.length === 2, 'both tools’ calls');
    expect(o.open()).toBe(0);
    // One call answers: its tool works again, the other still waits in `suspendable`.
    nap.calls[0]!.answer();
    await until(() => o.open() > 0, 'the one tool’s work after its call', 1_000);
    expect(o.open()).toBe(1);
    nap.calls[1]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
  }, 20_000);

  it('[U-2][U-3][A-16] cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(slow, nap.route);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    // Restate suspends the invocation: the attempt ends, and what it awaits fails.
    first.kill();
    nap.calls[0]!.fail(new Error('the attempt ended'));
    const retried = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 2, 'the retried tool’s call');
    expect(nap.calls[1]!.attempt).toBe(2);
    expect(nap.calls[1]!.call.idempotencyKey).toBe(nap.calls[0]!.call.idempotencyKey);
    nap.calls[1]!.answer();
    expect(await retried.result).toMatch(/^Answered after 0.05 s/);
    // The first request's reply was stored: the model is asked again only for the tool's result.
    expect(requests(from)).toHaveLength(2);
  }, 20_000);
});
