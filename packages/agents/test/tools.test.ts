// A tool of each integration kept alive and stopped by the attempt's stop
// signal, offline, on the slow services' scripted models (test/slow*.ts).
import { performance } from 'node:perf_hooks';
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer as pi, slow } from './slow.ts';
import { answer as langgraph, slowLangGraph } from './slow-langgraph.ts';
import { answer as opencode, slowOpenCode } from './slow-opencode.ts';
import { asked } from './fakes/slow.ts';
import { objectOf, until } from './attempt.ts';

type Answer = (
  ctx: restate.SessionContext,
  message: string,
  options: { seconds: number; workSeconds?: number; heeds?: boolean; naps?: number },
) => Promise<string>;

const services: [string, { readonly name: string }, Answer][] = [
  ['pi', slow, pi],
  ['LangGraph', slowLangGraph, langgraph],
  ['OpenCode', slowOpenCode, opencode],
];

const worked = (from: number) => asked.slice(from).filter((r) => r.text === '(work)');

describe.each(services)('%s, a tool that works itself', (_name, object, answer) => {
  it('is kept alive while it works, and answers once it is done: the model is asked twice', async () => {
    const from = asked.length;
    const o = objectOf(object, async () => undefined);
    const run = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, workSeconds: 0.5 }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    expect(o.open()).toBeGreaterThan(0);
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(worked(from)).toEqual([expect.objectContaining({ how: 'answered' })]);
    expect(asked.slice(from).filter((r) => r.text !== '(work)')).toHaveLength(2);
  }, 20_000);

  it('is stopped by a cancellation: its work ends as aborted at once, the turn with the CancelledError, and the next message is one request', async () => {
    const from = asked.length;
    const o = objectOf(object, async () => undefined);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, workSeconds: 30 }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    expect(o.open()).toBeGreaterThan(0);
    const cancelled = performance.now();
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(performance.now() - cancelled).toBeLessThan(1_000);
    const [work] = worked(from);
    expect(work).toMatchObject({ how: 'aborted' });
    expect(work!.ended! - cancelled).toBeLessThan(1_000);
    for (const request of asked.slice(from).filter((r) => r.began >= cancelled)) expect(request.how).toBe('aborted');
    const before = asked.length;
    const second = await o.run('inv2', (ctx) => answer(ctx, 'Second', { seconds: 0.05 })).result;
    expect(second).toMatch(/^Answered after 0.05 s/);
    expect(asked.slice(before).map(({ text, how }) => ({ text, how }))).toEqual([
      { text: expect.stringContaining('Second'), how: 'answered' },
    ]);
  }, 20_000);
});

describe.each(services)('%s, a tool whose attempt ends while it works', (_name, object, answer) => {
  it('is stopped at once, and the retried attempt goes on with the turn and answers', async () => {
    const from = asked.length;
    const o = objectOf(object, async () => undefined);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, workSeconds: 30 }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    const killed = performance.now();
    first.kill();
    await until(() => worked(from)[0]!.how !== undefined, 'the work’s end', 1_000);
    expect(worked(from)[0]).toMatchObject({ how: 'aborted' });
    expect(worked(from)[0]!.ended! - killed).toBeLessThan(1_000);
    const retried = await o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, workSeconds: 0.05 })).result;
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
    expect(asked.slice(from).filter((r) => r.text !== '(work)' && r.how === 'answered')).toHaveLength(1);
  }, 20_000);

  it('[C-5][A-23] LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end', async () => {
    const from = asked.length;
    const o = objectOf(slowLangGraph, async () => undefined);
    const first = o.run('inv1', (ctx) => langgraph(ctx, 'First', { seconds: 0.05, workSeconds: 0.5, heeds: false }));
    await until(() => worked(from).length > 0, 'the tool’s work');
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(worked(from)[0]!.how).toBeUndefined();
    await until(() => worked(from)[0]!.how !== undefined, 'the work’s end');
    expect(worked(from)[0]).toMatchObject({ how: 'answered' });
  }, 20_000);

  it('[C-13] OpenCode (never reads signal): the turn ends with CancelledError at once, and the tool runs on', async () => {
    const from = asked.length;
    const o = objectOf(slowOpenCode, async () => undefined);
    const first = o.run('inv1', (ctx) =>
      opencode(ctx, 'First', { seconds: 0.05, workSeconds: 0.5, heeds: false, readsSignal: false }),
    );
    await until(() => worked(from).length > 0, 'the tool’s work');
    const cancelled = performance.now();
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(performance.now() - cancelled).toBeLessThan(1_000);
    expect(worked(from)[0]!.how).toBeUndefined();
    await until(() => worked(from)[0]!.how !== undefined, 'the work’s end');
    expect(worked(from)[0]).toMatchObject({ how: 'answered' });
  }, 20_000);

  it('[C-13] OpenCode (reads signal, ignores it): OpenCode waits for the tool to finish within its grace window, then ends cancelled', async () => {
    const from = asked.length;
    const o = objectOf(slowOpenCode, async () => undefined);
    const first = o.run('inv1', (ctx) =>
      opencode(ctx, 'First', { seconds: 0.05, workSeconds: 0.5, heeds: false, readsSignal: true }),
    );
    await until(() => worked(from).length > 0, 'the tool’s work');
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(worked(from)[0]).toMatchObject({ how: 'answered' });
  }, 20_000);
});

describe('LangGraph, two tool calls of one reply', () => {
  it('[U-7] share the run scope while they work, and a cancellation stops both', async () => {
    const from = asked.length;
    const o = objectOf(slowLangGraph, async () => undefined);
    const first = o.run('inv1', (ctx) => langgraph(ctx, 'First', { seconds: 0.05, workSeconds: 30, naps: 2 }));
    await until(() => worked(from).length === 2, 'both tools’ work');
    expect(o.open()).toBe(1);
    const cancelled = performance.now();
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    await until(() => worked(from).every((w) => w.how !== undefined), 'both works’ ends', 1_000);
    expect(worked(from).map((w) => w.how)).toEqual(['aborted', 'aborted']);
    for (const w of worked(from)) expect(w.ended! - cancelled).toBeLessThan(1_000);
    await until(() => o.open() === 0, 'the scope closed', 1_000);
  }, 20_000);
});
