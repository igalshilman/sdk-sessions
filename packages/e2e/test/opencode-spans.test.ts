// Spans and real-server suspension of an OpenCode turn in Restate's attempt record.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { APICallError } from '@ai-sdk/provider';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { ask, messages, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CONTINUE, MODEL, script, scriptedFetch, scriptedPlugin, textOf } from '../../agents/test/fakes/opencode.ts';
import { attach, type Event, events, held, outcomes, resolveAwakeable, send, serve, skip, until } from './restate.ts';

const FAILS = 'the scripted model rejects this request (400 Bad Request)';

const spanStock = restate.sessionObject({
  name: 'OpenCodeSpanStock',
  handlers: { count: async (_ctx: restate.SessionContext, sku: string) => `${sku}: 7 in stock` },
});

const spanHeld = restate.object({
  name: 'OpenCodeSpanHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`OpenCodeSpanHeld/${ctx.key}`, id);
      return promise;
    },
  },
});

const bySku = z.object({ sku: z.string() });

function toolsOf(ctx: restate.SessionContext): Plugin.Plugin {
  return {
    id: 'e2e.spans.tools',
    async setup(plugin) {
      const reg = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'lookup',
          description: 'Looks up stock.',
          input: bySku,
          options: { codemode: false },
          execute: async ({ sku }) => {
            await sleep(250);
            const count = await ctx
              .rpc(spanStock, 'main', { idempotencyKey: `${ctx.request.id}:lookup:${sku}` })
              .count(sku);
            return { content: count };
          },
        });
        editor.add({
          name: 'note',
          description: 'Notes a product.',
          input: bySku,
          options: { codemode: false },
          execute: async ({ sku }) => {
            await sleep(250);
            await ctx.db.execute('INSERT INTO notes (sku) VALUES (?)', [sku]);
            return { content: `noted ${sku}` };
          },
        });
        editor.add({
          name: 'broken',
          description: 'Always fails.',
          input: bySku,
          options: { codemode: false },
          execute: async () => {
            throw new Error('the tool broke');
          },
        });
        editor.add({
          name: 'wait',
          description: 'Waits for an awakeable in ctx.suspendable.',
          input: bySku,
          options: { codemode: false },
          execute: async ({ sku }) => {
            const answer = await ctx.suspendable(() =>
              ctx.rpc<string>({
                service: 'OpenCodeSpanHeld',
                key: ctx.key,
                handler: 'wait',
                input: null,
                idempotencyKey: `${ctx.request.id}:wait:${sku}`,
              }),
            );
            return { content: answer };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

const openCodeSpans = restate.sessionObject({
  name: 'OpenCodeSpans',
  schema: ['CREATE TABLE notes (sku TEXT NOT NULL)'],
  handlers: {
    chat: async (ctx: restate.SessionContext, message: string) => {
      script.response = 'streams';
      script.lead = undefined;
      script.reply = ({ prompt }) => {
        const firstUser = prompt.find((m) => m.role === 'user');
        const mode = firstUser ? textOf(firstUser) : '';
        const last = prompt.at(-1)!;
        const toolResults = prompt.filter((m) => m.role === 'tool').length;
        if (mode === 'fail') {
          throw new APICallError({
            message: FAILS,
            url: 'https://scripted.invalid/v1',
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          });
        }
        if (CONTINUE.test(textOf(last))) {
          return { call: { id: `call_${randomUUID()}`, name: 'wait', input: { sku: 'A7' } } };
        }
        if (mode === 'sequence' && toolResults === 0) {
          return { call: { id: `call_${randomUUID()}`, name: 'lookup', input: { sku: 'A7' } } };
        }
        if (mode === 'sequence' && toolResults === 1) {
          return { call: { id: `call_${randomUUID()}`, name: 'note', input: { sku: 'A7' } } };
        }
        if ((mode === 'broken' || mode === 'wait') && toolResults === 0) {
          return { call: { id: `call_${randomUUID()}`, name: mode, input: { sku: 'A7' } } };
        }
        return { text: `answered after ${toolResults} tool results` };
      };
      const options: OpenCodeOptions = {
        config: { default_agent: 'build' },
        model: MODEL,
        agent: 'build',
        fetch: scriptedFetch,
        plugins: [scriptedPlugin, toolsOf(ctx)],
      };
      return ask(ctx, options, message);
    },
    history: async (ctx: restate.SessionContext) =>
      (
        await messages(ctx, { config: { default_agent: 'build' }, model: MODEL, agent: 'build', fetch: scriptedFetch })
      ).map((m) => m.type),
  },
});

interface Shown {
  name: string;
  parent: string;
  attempt: number;
  ended: 'ok' | 'failed' | 'open';
  failure?: string;
}

async function spansOf(id: string): Promise<{ shown: Shown[]; nested: [string, string][]; late: string[] }> {
  const record: Event[] = await events(id);
  const byId = new Map<string, Shown>();
  const ended = new Set<string>();
  const nested: [string, string][] = [];
  const late: string[] = [];
  let attempt = 0;
  for (const event of record) {
    if (event.ty === 'AttemptStarted') attempt++;
    const parent = event.parent_span_id as number | undefined;
    if (parent !== undefined && parent !== 0 && ended.has(`${attempt}/${parent}`)) {
      late.push(JSON.stringify(event));
    }
    if (event.ty === 'ActionRecorded' && parent !== undefined && parent !== 0) {
      nested.push([String(event.name), byId.get(`${attempt}/${parent}`)?.name ?? '?']);
    }
    if (event.ty === 'SpanStarted') {
      byId.set(`${attempt}/${event.span_id as number}`, {
        name: String(event.name),
        parent: parent ? (byId.get(`${attempt}/${parent}`)?.name ?? '?') : '-',
        attempt,
        ended: 'open',
      });
    }
    if (event.ty === 'SpanEnded') {
      const key = `${attempt}/${event.span_id as number}`;
      ended.add(key);
      const span = byId.get(key);
      if (span !== undefined) {
        const result = event.result as { variant?: string; message?: string } | undefined;
        span.ended = result?.variant === 'failure' ? 'failed' : 'ok';
        if (result?.variant === 'failure') span.failure = result.message;
      }
    }
  }
  return { shown: [...byId.values()], nested, late };
}

describe.skipIf(skip)("the spans of an OpenCode turn in Restate's record, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([openCodeSpans, spanStock, spanHeld]));
  });
  afterAll(async () => {
    await close?.();
  });

  it('[T-47] a turn of two tool rounds records model and tool spans side by side with no nested actions or late spans', async () => {
    const id = await send('OpenCodeSpans/seq/chat', 'sequence');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.name, s.parent, s.ended])).toEqual([
      ['model scripted/scripted', '-', 'ok'],
      ['tool lookup', '-', 'ok'],
      ['model scripted/scripted', '-', 'ok'],
      ['tool note', '-', 'ok'],
      ['model scripted/scripted', '-', 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  }, 30_000);

  it('[T-47][T-42][A-52] a failing tool ends its span with the error; a 400 model error ends its span and fails terminally', async () => {
    const broken = await send('OpenCodeSpans/broken/chat', 'broken');
    expect(await attach(broken)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect((await spansOf(broken)).shown.map((s) => [s.name, s.ended, s.failure])).toEqual([
      ['model scripted/scripted', 'ok', undefined],
      ['tool broken', 'failed', 'the tool broke'],
      ['model scripted/scripted', 'ok', undefined],
    ]);

    const failed = await send('OpenCodeSpans/fail/chat', 'fail');
    const reply = await attach(failed);
    expect(reply.status).toBe(500);
    const bodyText = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    expect(bodyText).toContain('unanswered: failed');
    expect(bodyText).not.toContain(FAILS);
    expect(await outcomes(failed)).toEqual(['returned']);
    const { shown } = await spansOf(failed);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.name).toBe('model scripted/scripted');
    expect(shown[0]!.ended).toBe('failed');
    expect(shown[0]!.failure).toContain(FAILS);
  }, 30_000);

  it('[T-47][U-9][U-10] a tool awaiting ctx.suspendable lets Restate suspend the turn; attempt 1 leaves spans open and attempt 2 resumes with a restart notice', async () => {
    const id = await send('OpenCodeSpans/wait/chat', 'wait');
    // Wait until Restate actually suspends the invocation (past the 3 s inactivity timeout).
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await until('the awakeable of OpenCodeSpanHeld/wait', () => held.has('OpenCodeSpanHeld/wait'));
    await resolveAwakeable(held.get('OpenCodeSpanHeld/wait')!, 'answered');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.attempt, s.name, s.ended])).toEqual([
      [1, 'model scripted/scripted', 'open'],
      [1, 'tool wait', 'open'],
      [2, 'model scripted/scripted', 'ok'],
      [2, 'tool wait', 'ok'],
      [2, 'model scripted/scripted', 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
    const histId = await send('OpenCodeSpans/wait/history', null);
    const hist = await attach(histId);
    expect(hist.status).toBe(200);
    expect(hist.body as string[]).toContain('synthetic');
  }, 60_000);
});
