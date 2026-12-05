// A pi tool kept alive and stopped by the attempt's stop signal, offline, on
// the slow service's scripted model (test/slow.ts, shaped as the examples),
// with a tool that works itself and calls nothing: while it works the attempt
// is kept alive (a scope is open), and a cancellation aborts its work at once,
// through the signal pi hands it, and ends the turn with the `CancelledError`;
// the attempt's end aborts it too, and the retried attempt goes on. A tool
// that ignores its signal runs to its end: pi waits for it before the turn
// ends as cancelled.
import { performance } from 'node:perf_hooks';
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer as pi, slow } from './slow.ts';
import { asked } from './fakes/slow.ts';
import { objectOf, until } from './attempt.ts';

/** The runs of the tool's work since `from`. */
const worked = (from: number) => asked.slice(from).filter((r) => r.text === '(work)');

describe('pi, a tool that works itself', () => {
  it('is kept alive while it works, and answers once it is done: the model is asked twice', async () => {
    const from = asked.length;
    const o = objectOf(slow, async () => undefined);
    const run = o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 0.05, workSeconds: 0.5 }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    expect(o.open()).toBeGreaterThan(0);
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(worked(from)).toEqual([expect.objectContaining({ how: 'answered' })]);
    expect(asked.slice(from).filter((r) => r.text !== '(work)')).toHaveLength(2);
  }, 20_000);

  it('is stopped by a cancellation: its work ends as aborted at once, the turn with the CancelledError, and the next message is one request', async () => {
    const from = asked.length;
    const o = objectOf(slow, async () => undefined);
    const first = o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 0.05, workSeconds: 30 }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    expect(o.open()).toBeGreaterThan(0);
    const cancelled = performance.now();
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(performance.now() - cancelled).toBeLessThan(1_000);
    const [work] = worked(from);
    expect(work).toMatchObject({ how: 'aborted' });
    expect(work!.ended! - cancelled).toBeLessThan(1_000);
    // No model request is answered after the cancellation.
    for (const request of asked.slice(from).filter((r) => r.began >= cancelled)) expect(request.how).toBe('aborted');
    const before = asked.length;
    const second = await o.run('inv2', (ctx) => pi(ctx, 'Second', { seconds: 0.05 })).result;
    expect(second).toMatch(/^Answered after 0.05 s/);
    expect(asked.slice(before).map(({ text, how }) => ({ text, how }))).toEqual([
      { text: expect.stringContaining('Second'), how: 'answered' },
    ]);
  }, 20_000);
});

describe('pi, a tool whose attempt ends while it works', () => {
  it('is stopped at once, and the retried attempt goes on with the turn and answers', async () => {
    const from = asked.length;
    const o = objectOf(slow, async () => undefined);
    const first = o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 0.05, workSeconds: 30 }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    const killed = performance.now();
    first.kill();
    await until(() => worked(from)[0]!.how !== undefined, 'the work’s end', 1_000);
    expect(worked(from)[0]).toMatchObject({ how: 'aborted' });
    expect(worked(from)[0]!.ended! - killed).toBeLessThan(1_000);
    const retried = await o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 0.05, workSeconds: 0.05 })).result;
    expect(retried).toMatch(/^Answered after 0.05 s/);
  }, 20_000);
});

describe('a tool that ignores its signal, cancelled while it works', () => {
  it('[C-4][A-20] pi: the tool runs to its end, and the turn then ends with the CancelledError', async () => {
    const from = asked.length;
    const o = objectOf(slow, async () => undefined);
    const first = o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 0.05, workSeconds: 0.5, heeds: false }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    const ended = performance.now();
    const [work] = worked(from);
    expect(work).toMatchObject({ how: 'answered' });
    expect(work!.ended!).toBeLessThanOrEqual(ended);
    // The model is not asked for the tool's result: its request is aborted as it starts.
    expect(asked.slice(from).filter((r) => r.text !== '(work)' && r.how === 'answered')).toHaveLength(1);
  }, 20_000);
});
