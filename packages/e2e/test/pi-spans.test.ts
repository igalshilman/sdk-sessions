// The spans of a pi turn in Restate's attempt record, against a real Restate
// server: each model request and each tool call of a turn run through
// `withPi` is a span, named for what it is, with what a tool does nested under
// its call's span (its call to another object, its statement's commit), and
// pi's own commits under none; one that fails ends with its error. The model
// is scripted (no key): what it asks for depends on the turn's message.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/agents/pi';
import { attach, type Event, events, held, outcomes, resolveAwakeable, send, serve, skip, until } from './restate.ts';

/** What a failing model request fails with: an error pi does not retry. */
const FAILS = 'the scripted model rejects this request (400 Bad Request)';

/** A reply that calls the tools `names`, each with the same arguments. */
const call = (...names: string[]) =>
  fauxAssistantMessage(
    names.map((name) => fauxToolCall(name, { sku: 'A7' })),
    { stopReason: 'toolUse' },
  );

/**
 * The scripted model: for a message `sequence`, the tool `lookup`, then `note`, then the answer; `parallel`, both in
 * one reply; `broken`, the tool `broken`; `wait`, the tool `wait`; `fail`, a request that fails.
 */
function scripted() {
  const faux = fauxProvider({ provider: 'scripted', models: [{ id: 'spans' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = (context) => {
    // Each reply queues the next: every request is answered.
    faux.appendResponses([reply]);
    const message = contentText(context.messages.find((m) => m.role === 'user')!.content, '');
    const results = context.messages.filter((m) => m.role === 'toolResult').length;
    if (message === 'fail') return fauxAssistantMessage([], { stopReason: 'error', errorMessage: FAILS });
    if (message === 'sequence' && results === 0) return call('lookup');
    if (message === 'sequence' && results === 1) return call('note');
    if (message === 'parallel' && results === 0) return call('lookup', 'note');
    if ((message === 'broken' || message === 'wait') && results === 0) return call(message);
    return fauxAssistantMessage(fauxText(`answered after ${results} tool results`));
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

const text = (t: string) => ({ output: [{ type: 'text' as const, text: t }] });

const spanStock = restate.sessionObject({
  name: 'SpanStock',
  handlers: { count: async (_ctx: restate.SessionContext, sku: string) => `${sku}: 7 in stock` },
});

const pi = withPi({
  models: scripted(),
  agent: { model: { provider: 'scripted', modelId: 'spans' } },
  tools: (ctx) => [
    defineTool({
      name: 'lookup',
      description: 'Looks up the stock of a product.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async ({ sku }, { callId }) => {
        await sleep(300);
        return text(await ctx.rpc(spanStock, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` }).count(sku));
      },
    }),
    defineTool({
      name: 'note',
      description: 'Notes a product.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async ({ sku }) => {
        await sleep(300);
        // A statement of the tool's own, on the object's database.
        await ctx.db.execute('INSERT INTO notes (sku) VALUES (?)', [sku]);
        return text(`noted ${sku}`);
      },
    }),
    defineTool({
      name: 'broken',
      description: 'Always fails.',
      parameters: obj({ sku: str() }),
      execute: async () => {
        throw new Error('the tool broke');
      },
    }),
    defineTool({
      name: 'wait',
      description: 'Waits for an answer.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async (_args, { callId }) =>
        text(
          await ctx.suspendable(() =>
            ctx.rpc<string>({
              service: 'SpanHeld',
              key: ctx.key,
              handler: 'wait',
              input: null,
              idempotencyKey: `${ctx.request.id}:${callId}`,
            }),
          ),
        ),
    }),
  ],
});

const spans = restate.sessionObject({
  name: 'Spans',
  schema: ['CREATE TABLE notes (sku TEXT NOT NULL)'],
  handlers: {
    chat: async (ctx: restate.SessionContext, message: string) => pi(ctx, ({ ask }) => ask(message)),
  },
});

const spanHeld = restate.object({
  name: 'SpanHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`SpanHeld/${ctx.key}`, id);
      return promise;
    },
  },
});

/** A span of the record: its name, its parent's name (`-` for none), its attempt, and how it ended. */
interface Shown {
  name: string;
  parent: string;
  attempt: number;
  ended: 'ok' | 'failed' | 'open';
  failure?: string;
}

/**
 * The spans of invocation `id`'s record, in the order they started; the actions nested under a span, as
 * `[action, span]`; and the actions that name as their parent a span that had already ended (`late`).
 */
async function spansOf(id: string): Promise<{ shown: Shown[]; nested: [string, string][]; late: string[] }> {
  const record: Event[] = await events(id);
  const byId = new Map<unknown, Shown>();
  const ended = new Set<unknown>();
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

describe.skipIf(skip)("the spans of a pi turn in Restate's record, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([spans, spanStock, spanHeld]));
  });
  afterAll(async () => {
    await close?.();
  });

  it("[T-39] a turn of two tool rounds: a span per model request and per tool call, in order, the tool's call to another object and its statement's commit nested under its tool span, pi's commits under none", async () => {
    const id = await send('Spans/seq/chat', 'sequence');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.name, s.parent, s.ended])).toEqual([
      ['model scripted/spans', '-', 'ok'],
      ['tool lookup', '-', 'ok'],
      ['model scripted/spans', '-', 'ok'],
      ['tool note', '-', 'ok'],
      ['model scripted/spans', '-', 'ok'],
    ]);
    // The tool's call and the commit of the tool's statement are under its span; pi's commits are under none.
    expect(nested).toEqual([
      ['SpanStock/count', 'tool lookup'],
      ['commit', 'tool note'],
    ]);
    expect(late).toEqual([]);
  });

  it('[T-39] two tool calls of one reply: a span each, both under no span, each with what its tool does under it, the model request before and after', async () => {
    const id = await send('Spans/par/chat', 'parallel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(nested.toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
      ['SpanStock/count', 'tool lookup'],
      ['commit', 'tool note'],
    ]);
    expect(shown[0]!.name).toBe('model scripted/spans');
    expect(
      shown
        .slice(1, 3)
        .map((s) => s.name)
        .toSorted(),
    ).toEqual(['tool lookup', 'tool note']);
    expect(shown.slice(3).map((s) => s.name)).toEqual(['model scripted/spans']);
    expect(shown.every((s) => s.parent === '-' && s.ended === 'ok')).toBe(true);
    expect(late).toEqual([]);
  });

  it("[T-39] a tool that throws: its span ends with the tool's error; a model request that fails: its span ends with the provider's error", async () => {
    const broken = await send('Spans/broken/chat', 'broken');
    expect(await attach(broken)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect((await spansOf(broken)).shown.map((s) => [s.name, s.ended, s.failure])).toEqual([
      ['model scripted/spans', 'ok', undefined],
      ['tool broken', 'failed', 'the tool broke'],
      ['model scripted/spans', 'ok', undefined],
    ]);
    const failed = await send('Spans/fail/chat', 'fail');
    expect((await attach(failed)).status).toBe(500);
    const { shown } = await spansOf(failed);
    expect(shown.map((s) => [s.name, s.ended])).toEqual([
      ['model scripted/spans', 'failed'],
      ['withPi.ask', 'failed'],
    ]);
    expect(shown[0]!.failure).toContain(FAILS);
  });

  it('[T-39] a turn that suspends in a tool: the tool span is left open, with no end in the record; the next attempt opens it again, then the model request', async () => {
    const id = await send('Spans/wait/chat', 'wait');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await until('the awakeable of SpanHeld/wait', () => held.has('SpanHeld/wait'));
    await resolveAwakeable(held.get('SpanHeld/wait')!, 'answered');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.attempt, s.name, s.ended])).toEqual([
      [1, 'model scripted/spans', 'ok'],
      [1, 'tool wait', 'open'],
      [2, 'tool wait', 'ok'],
      [2, 'model scripted/spans', 'ok'],
    ]);
    expect(nested).toEqual([
      ['SpanHeld/wait', 'tool wait'],
      ['SpanHeld/wait', 'tool wait'],
    ]);
    expect(late).toEqual([]);
  });
});
