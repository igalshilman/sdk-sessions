// Spans of an OpenCode turn: normal steps, nesting, observe-only comparison,
// retries, cancellation (`aborted`), attempt end (no end), and edge event orders.
import { APICallError } from '@ai-sdk/provider';
import type { Session } from '@opencode/core/session';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { ask, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { bootOpenCode, SpanTracker } from '../src/opencode/host.ts';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bankDyingIn, endOf, objectOf, type Span, until } from './attempt.ts';
import { MODEL, script, scriptedFetch, scriptedPlugin, teller } from './fakes/opencode.ts';

const bank = restate.sessionObject({ name: 'opencode_spans', handlers: {} });
const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const MODEL_SPAN = 'model scripted/scripted';

function transferPlugin(ctx: restate.SessionContext, innerSpan = false): Plugin.Plugin {
  return {
    id: 'test.transfer',
    async setup(plugin) {
      const reg = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'transfer',
          description: 'Move money.',
          input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
          options: { codemode: false },
          execute: async (move) => {
            const call = () =>
              ctx
                .rpc(books, 'main', {
                  idempotencyKey: `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`,
                })
                .transfer(move);
            const moved = innerSpan ? await ctx.span('inner', call) : await call();
            return { content: moved };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

function optionsOf(ctx: restate.SessionContext, extra: Plugin.Plugin[] = [], innerSpan = false): OpenCodeOptions {
  return {
    config: { default_agent: 'build' },
    model: MODEL,
    agent: 'build',
    fetch: scriptedFetch,
    plugins: [scriptedPlugin, transferPlugin(ctx, innerSpan), ...extra],
  };
}

beforeEach(() => {
  script.requests.length = 0;
  script.titles.length = 0;
  script.signals.length = 0;
  script.response = 'streams';
  script.lead = undefined;
  script.reply = teller;
});

describe('OpenCode spans in a turn', () => {
  it('[T-47] records model and tool spans under the enclosing span; what a tool opens is beside its span', async () => {
    const { object } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run(
      'inv1',
      (ctx) => ctx.span('outer', () => ask(ctx, optionsOf(ctx, [], true), 'Please move 5 from 1 to 2')),
      { spans },
    ).result;
    expect(answer).toBe('Done: moved 5');
    expect(spans).toEqual([
      { name: 'outer' },
      { name: MODEL_SPAN, parent: 'outer' },
      { name: 'tool transfer', parent: 'outer' },
      { name: 'inner', parent: 'outer' },
      { name: MODEL_SPAN, parent: 'outer' },
    ]);
    for (const s of spans) expect(endOf(s)).toBeDefined();
  }, 30_000);

  it('[T-47] observes only: a turn with SpanTracker makes the same requests, tool calls, messages, and commits as one without it', async () => {
    const runTurn = async (withSpans: boolean) => {
      script.requests.length = 0;
      const { object, calls } = bankDyingIn(bank, []);
      let commits = 0;
      const spans: Span[] = [];
      const answer = await object.run(
        'inv1',
        async (ctx) => {
          if (withSpans) return ask(ctx, optionsOf(ctx), 'Please move 5 from 1 to 2');
          const host = await bootOpenCode(database(ctx.db, 'opencode'), {
            config: { default_agent: 'build' },
            fetch: scriptedFetch,
            plugins: [scriptedPlugin, transferPlugin(ctx)],
          });
          try {
            const sid = 'ses_main' as Session.ID;
            const mid = 'msg_inv1' as SessionMessage.ID;
            await host.run(
              host.session.create({
                id: sid,
                location: { directory: process.cwd() as never },
                model: MODEL as never,
                agent: 'build' as never,
              }),
            );
            await host.run(
              host.session.prompt({
                sessionID: sid,
                id: mid,
                text: 'Please move 5 from 1 to 2',
                delivery: 'queue',
                resume: true,
              }),
            );
            await host.run(host.session.wait(sid));
            const all = await host.run(host.session.messages({ sessionID: sid, order: 'asc' }));
            const reply = all.findLast((m) => m.type === 'assistant');
            return reply && reply.type === 'assistant'
              ? reply.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('')
              : '';
          } finally {
            await host.close();
          }
        },
        { onSync: async () => void commits++, spans },
      ).result;
      return {
        answer,
        requests: script.requests.length,
        calls: calls.map(([, c]) => [c.method, c.parameter, c.idempotencyKey]),
        commits,
        spans,
      };
    };

    const without = await runTurn(false);
    const withIt = await runTurn(true);
    expect(without.spans).toEqual([]);
    expect(withIt.spans.map((s) => s.name)).toEqual([MODEL_SPAN, 'tool transfer', MODEL_SPAN]);
    expect({ answer: withIt.answer, requests: withIt.requests, calls: withIt.calls, commits: withIt.commits }).toEqual({
      answer: without.answer,
      requests: without.requests,
      calls: without.calls,
      commits: without.commits,
    });
  }, 30_000);

  it('[T-47][A-52] ends a retried model request span with its bounded error and opens a new span for the retry', async () => {
    const longDetail = `rate limit ${'x'.repeat(1_200)}`;
    let tries = 0;
    script.reply = () => {
      tries++;
      if (tries === 1) {
        throw new APICallError({
          message: longDetail,
          url: 'https://scripted.invalid/v1',
          requestBodyValues: {},
          statusCode: 500,
          isRetryable: true,
        });
      }
      return { text: 'Recovered' };
    };
    const fastRetry: Plugin.Plugin = {
      id: 'test.fast-retry',
      async setup(plugin) {
        const reg = await plugin.session.hook('retry', (ev) => {
          ev.decision = { retry: true, delay: 1 };
        });
        return () => reg.dispose();
      },
    };
    const { object } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run('inv1', (ctx) => ask(ctx, optionsOf(ctx, [fastRetry]), 'Hello'), { spans }).result;
    expect(answer).toBe('Recovered');
    expect(spans).toHaveLength(2);
    expect(spans[0]!.name).toBe(MODEL_SPAN);
    expect(spans[0]!.failure).toBe(`${longDetail.slice(0, 1000)}…`);
    expect(spans[1]).toEqual({ name: MODEL_SPAN });
  }, 30_000);

  it.each(['streams', 'waits'] as const)(
    '[T-47][C-12] cancellation during a %s model request ends its span as aborted',
    async (mode) => {
      script.response = mode;
      const inModel = Promise.withResolvers<void>();
      script.reply = (_req, signal) =>
        new Promise((_resolve, reject) => {
          inModel.resolve();
          signal?.addEventListener('abort', () => reject(new Error('model aborted')), { once: true });
        });
      const object = objectOf(bank, async () => undefined);
      const spans: Span[] = [];
      const run = object.run('inv1', (ctx) => ask(ctx, optionsOf(ctx), 'Hello'), { spans });
      await inModel.promise;
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      expect(spans).toEqual([{ name: MODEL_SPAN, failure: 'aborted' }]);
      expect(endOf(spans[0]!)).toBeDefined();
    },
    30_000,
  );

  it('[T-47][C-12][C-13] cancellation during a tool that heeds signal ends tool and step spans as aborted', async () => {
    const inTool = Promise.withResolvers<void>();
    script.reply = () => ({ call: { id: 'call_1', name: 'wait', input: {} } });
    const waitTool: Plugin.Plugin = {
      id: 'test.wait',
      async setup(plugin) {
        const reg = await plugin.tool.transform((editor) => {
          for (const { id } of editor.list()) editor.remove(id);
          editor.add({
            name: 'wait',
            description: 'Waits for abort.',
            input: z.object({}),
            options: { codemode: false },
            execute: async (_input, { signal }) =>
              new Promise((_resolve, reject) => {
                inTool.resolve();
                signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
              }),
          });
        });
        return () => reg.dispose();
      },
    };
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    const run = object.run(
      'inv1',
      (ctx) =>
        ask(
          ctx,
          {
            config: { default_agent: 'build' },
            model: MODEL,
            agent: 'build',
            fetch: scriptedFetch,
            plugins: [scriptedPlugin, waitTool],
          },
          'Wait',
        ),
      { spans },
    );
    await inTool.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: MODEL_SPAN, failure: 'aborted' },
      { name: 'tool wait', failure: 'aborted' },
    ]);
    for (const s of spans) expect(endOf(s)).toBeDefined();
  }, 30_000);

  it('[T-47] attempt end during a model request leaves the open span with no end in the record', async () => {
    script.response = 'waits';
    const inModel = Promise.withResolvers<void>();
    script.reply = (_req, signal) =>
      new Promise((_resolve, reject) => {
        inModel.resolve();
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    const run = object.run('inv1', (ctx) => ask(ctx, optionsOf(ctx), 'Hello'), { spans });
    await inModel.promise;
    run.kill();
    await run.result.catch(() => {});
    expect(spans).toEqual([{ name: MODEL_SPAN }]);
    expect(endOf(spans[0]!)).toBeUndefined();
  }, 30_000);
});

describe('SpanTracker event-ordering edge cases', () => {
  function fakePluginHost(opts: { throwOnHook?: number } = {}) {
    let modelHook:
      | ((made: { kind: string; sessionID: string; model: { providerID: string; id: string } }) => void)
      | undefined;
    let beforeHook: ((call: { id: string; tool: string }) => void) | undefined;
    let afterHook: ((call: { id: string; status: string; error?: { message: string } }) => void) | undefined;
    const disposed: string[] = [];
    let subscribed = false;
    let returned = false;
    const queue: unknown[] = [];
    let waiter: ((res: IteratorResult<unknown>) => void) | undefined;

    const push = (ev: unknown) => {
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        w({ value: ev, done: false });
      } else {
        queue.push(ev);
      }
    };

    let hookIndex = 0;
    const makeReg = (name: string) => {
      hookIndex++;
      if (opts.throwOnHook === hookIndex) return Promise.reject(new Error(`hook ${name} failed`));
      return Promise.resolve({ dispose: async () => void disposed.push(name) });
    };

    const host = {
      session: {
        hook: (_name: string, cb: NonNullable<typeof modelHook>) => {
          modelHook = cb;
          return makeReg('model.request');
        },
      },
      tool: {
        hook: (name: string, cb: unknown) => {
          if (name === 'execute.before') beforeHook = cb as typeof beforeHook;
          else afterHook = cb as typeof afterHook;
          return makeReg(name);
        },
      },
      event: {
        subscribe: () => {
          subscribed = true;
          return {
            [Symbol.asyncIterator]: () => ({
              next: () => {
                if (returned) return Promise.resolve({ value: undefined, done: true });
                if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
                return new Promise<IteratorResult<unknown>>((resolve) => {
                  waiter = resolve;
                });
              },
              return: () => {
                returned = true;
                if (waiter) {
                  const w = waiter;
                  waiter = undefined;
                  w({ value: undefined, done: true });
                }
                return Promise.resolve({ value: undefined, done: true });
              },
            }),
          };
        },
      },
    };

    return {
      host,
      emitModel: (sessionID: string, model = MODEL) => modelHook?.({ kind: 'primary', sessionID, model }),
      emitBefore: (id: string, tool: string) => beforeHook?.({ id, tool }),
      emitAfter: (id: string, status: 'ok' | 'error', message = '') =>
        afterHook?.({ id, status, ...(status === 'error' ? { error: { message } } : {}) }),
      emitEvent: push,
      state: () => ({ disposed, subscribed, returned }),
    };
  }

  it('[T-47] closes an untied request span when step.failed or retry.scheduled arrives before step.started', async () => {
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    await object.run(
      'inv1',
      async (ctx) => {
        const tracker = new SpanTracker(ctx);
        const fake = fakePluginHost();
        const teardown = await tracker.plugin().setup(fake.host as never);
        fake.emitModel('ses_1');
        fake.emitEvent({
          type: 'session.retry.scheduled',
          data: { sessionID: 'ses_1', assistantMessageID: 'm1', error: { message: 'retry err' } },
        });
        await until(() => endOf(spans[0]!) !== undefined, 'first span ended');
        fake.emitModel('ses_1');
        fake.emitEvent({
          type: 'session.step.failed',
          data: { sessionID: 'ses_1', assistantMessageID: 'm2', error: { message: 'fatal err' } },
        });
        await until(() => spans.length === 2 && endOf(spans[1]!) !== undefined, 'second span ended');
        await teardown?.();
        tracker.close();
      },
      { spans },
    ).result;
    expect(spans).toEqual([
      { name: MODEL_SPAN, failure: 'retry err' },
      { name: MODEL_SPAN, failure: 'fatal err' },
    ]);
  });

  it('[T-47] keeps step.failed when a stream emits tool.called and step.streamed before failing', async () => {
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    await object.run(
      'inv1',
      async (ctx) => {
        const tracker = new SpanTracker(ctx);
        const fake = fakePluginHost();
        const teardown = await tracker.plugin().setup(fake.host as never);
        fake.emitModel('ses_1');
        fake.emitEvent({
          type: 'session.step.started',
          data: { sessionID: 'ses_1', assistantMessageID: 'm1', model: MODEL },
        });
        fake.emitEvent({ type: 'session.tool.called', data: { sessionID: 'ses_1', assistantMessageID: 'm1' } });
        fake.emitEvent({ type: 'session.step.streamed', data: { sessionID: 'ses_1', assistantMessageID: 'm1' } });
        fake.emitEvent({
          type: 'session.step.failed',
          data: { sessionID: 'ses_1', assistantMessageID: 'm1', error: { message: 'stream broke' } },
        });
        await until(() => endOf(spans[0]!) !== undefined, 'span failed');
        await teardown?.();
        tracker.close();
      },
      { spans },
    ).result;
    expect(spans).toEqual([{ name: MODEL_SPAN, failure: 'stream broke' }]);
  });

  it('[T-47] disposes earlier hooks and never subscribes to events if a hook registration throws in setup', async () => {
    const object = objectOf(bank, async () => undefined);
    const fake = fakePluginHost({ throwOnHook: 3 });
    await expect(
      object.run('inv1', async (ctx) => {
        const tracker = new SpanTracker(ctx);
        await tracker.plugin().setup(fake.host as never);
      }).result,
    ).rejects.toThrow('hook execute.after failed');
    expect(fake.state()).toEqual({
      disposed: ['model.request', 'execute.before'],
      subscribed: false,
      returned: false,
    });
  });
});
