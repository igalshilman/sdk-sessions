// The spans of a LangGraph turn in Restate's attempt record, against a real
// Restate server: each node's run, each model request and each tool call of a
// turn run through `ask` is a span, named for what it is, side by
// side under the span the turn runs in (none here): LangChain's callbacks
// open them and nothing runs inside them, so what a tool does (its call to
// another object, its statement's commit) is under no span, as LangGraph's
// commits are; one that fails ends with its error. The model is scripted (no key):
// what it asks for depends on the turn's message.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { ask, sessionContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import {
  admin,
  attach,
  type Event,
  events,
  held,
  outcomes,
  resolveAwakeable,
  send,
  serve,
  skip,
  until,
} from './restate.ts';

/** What a failing model request fails with. */
const FAILS = 'the scripted model rejects this request (400 Bad Request)';

/** A reply that calls the tools `names`, each with the same arguments. */
const call = (...names: string[]) =>
  new AIMessage({
    content: '',
    tool_calls: names.map((name, i) => ({ id: `call_${name}_${i}`, name, args: { sku: 'A7' } })),
  });

/**
 * The scripted model `scripted/spans`: for a message `sequence`, the tool `lookup`, then `note`, then the answer;
 * `parallel`, both in one reply; `broken`, the tool `broken`; `wait`, the tool `wait`; `fail`, a request that fails.
 */
class Scripted extends BaseChatModel {
  override _llmType() {
    return 'scripted';
  }

  override getLsParams(options: this['ParsedCallOptions']): ReturnType<BaseChatModel['getLsParams']> {
    return { ...super.getLsParams(options), ls_provider: 'scripted', ls_model_name: 'spans' };
  }

  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const message = messages.find((m) => m.getType() === 'human')!.text;
    const results = messages.filter((m) => m.getType() === 'tool').length;
    let reply: AIMessage;
    if (message === 'fail') throw new Error(FAILS);
    else if (message === 'sequence' && results === 0) reply = call('lookup');
    else if (message === 'sequence' && results === 1) reply = call('note');
    else if (message === 'parallel' && results === 0) reply = call('lookup', 'note');
    else if ((message === 'broken' || message === 'wait') && results === 0) reply = call(message);
    else reply = new AIMessage(`answered after ${results} tool results`);
    return { generations: [{ text: reply.text, message: reply }] };
  }
}

const spanStock = restate.sessionObject({
  name: 'GraphSpanStock',
  handlers: { count: async (_ctx: restate.SessionContext, sku: string) => `${sku}: 7 in stock` },
});

const bySku = z.object({ sku: z.string() });

/** The tools, defined once; each reads the invocation's `ctx` from its run config. */
const graphTools = [
  tool(
    async ({ sku }, config) => {
      const ctx = sessionContext(config);
      await sleep(300);
      return ctx.rpc(spanStock, 'main', { idempotencyKey: `${ctx.key}:${config.toolCall!.id}` }).count(sku);
    },
    { name: 'lookup', description: 'Looks up the stock of a product.', schema: bySku },
  ),
  tool(
    async ({ sku }, config) => {
      const ctx = sessionContext(config);
      await sleep(300);
      // A statement of the tool's own, on the object's database.
      await ctx.db.execute('INSERT INTO notes (sku) VALUES (?)', [sku]);
      return `noted ${sku}`;
    },
    { name: 'note', description: 'Notes a product.', schema: bySku },
  ),
  tool(
    async () => {
      throw new Error('the tool broke');
    },
    { name: 'broken', description: 'Always fails.', schema: bySku },
  ),
  tool(
    async (_args, config) => {
      const ctx = sessionContext(config);
      return ctx.suspendable(() =>
        ctx.rpc<string>({
          service: 'GraphSpanHeld',
          key: ctx.key,
          handler: 'wait',
          input: null,
          idempotencyKey: `${ctx.key}:${config.toolCall!.id}`,
        }),
      );
    },
    { name: 'wait', description: 'Waits for an answer.', schema: bySku },
  ),
];

const model = new Scripted({}).bindTools(graphTools);
const app = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages }) => ({ messages: [await model.invoke(messages)] }))
  .addNode('tools', new ToolNode(graphTools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

const spans = restate.sessionObject({
  name: 'GraphSpans',
  schema: ['CREATE TABLE notes (sku TEXT NOT NULL)'],
  handlers: {
    chat: async (ctx: restate.SessionContext, message: string) => ask(ctx, app, message),
  },
});

const spanHeld = restate.object({
  name: 'GraphSpanHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`GraphSpanHeld/${ctx.key}`, id);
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

/** A tool round: the node `model` and its request, then the node `tools` and the calls `tools`. */
const round = (...tools: string[]) => [
  ['node model', '-', 'ok'],
  ['model scripted/spans', '-', 'ok'],
  ['node tools', '-', 'ok'],
  ...tools.map((name) => [`tool ${name}`, '-', 'ok']),
];
/** The last step: the node `model` and its request, which answers. */
const answer = [
  ['node model', '-', 'ok'],
  ['model scripted/spans', '-', 'ok'],
];

describe.skipIf(skip)("the spans of a LangGraph turn in Restate's record, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([spans, spanStock, spanHeld]));
  });
  afterAll(async () => {
    await close?.();
  });

  it("[T-40] a turn of two tool rounds: a span per node's run, model request and tool call, in order, side by side; the tool's call to another object and its statement's commit under no span", async () => {
    const id = await send('GraphSpans/seq/chat', 'sequence');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.name, s.parent, s.ended])).toEqual([...round('lookup'), ...round('note'), ...answer]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  });

  it('[T-40] two tool calls of one reply: a span each, inside the node `tools`, the model request before and after', async () => {
    const id = await send('GraphSpans/par/chat', 'parallel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(nested).toEqual([]);
    expect(shown.slice(0, 3).map((s) => s.name)).toEqual(['node model', 'model scripted/spans', 'node tools']);
    expect(
      shown
        .slice(3, 5)
        .map((s) => s.name)
        .toSorted(),
    ).toEqual(['tool lookup', 'tool note']);
    expect(shown.slice(5).map((s) => s.name)).toEqual(['node model', 'model scripted/spans']);
    expect(shown.every((s) => s.parent === '-' && s.ended === 'ok')).toBe(true);
    expect(late).toEqual([]);
  });

  it("[T-40] a tool that throws: its span ends with the tool's error; a model request that fails: its span and its node's end with the error, and Restate retries the attempt", async () => {
    const broken = await send('GraphSpans/broken/chat', 'broken');
    expect(await attach(broken)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect((await spansOf(broken)).shown.map((s) => [s.name, s.ended, s.failure])).toEqual([
      ['node model', 'ok', undefined],
      ['model scripted/spans', 'ok', undefined],
      ['node tools', 'ok', undefined],
      ['tool broken', 'failed', 'the tool broke'],
      ['node model', 'ok', undefined],
      ['model scripted/spans', 'ok', undefined],
    ]);
    const failed = await send('GraphSpans/fail/chat', 'fail');
    await until('a second attempt', async () => (await outcomes(failed)).length >= 2);
    await admin(failed, 'cancel');
    expect((await attach(failed)).status).toBe(409);
    const { shown } = await spansOf(failed);
    const first = shown.filter((s) => s.attempt === 1);
    expect(first.map((s) => [s.name, s.ended])).toEqual([
      ['node model', 'failed'],
      ['model scripted/spans', 'failed'],
    ]);
    expect(first[1]!.failure).toContain(FAILS);
  });

  it('[T-40] a turn that suspends in a tool: its spans are left open, with no end in the record; the next attempt opens them again, then the model request', async () => {
    const id = await send('GraphSpans/wait/chat', 'wait');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await until('the awakeable of GraphSpanHeld/wait', () => held.has('GraphSpanHeld/wait'));
    await resolveAwakeable(held.get('GraphSpanHeld/wait')!, 'answered');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.attempt, s.name, s.ended])).toEqual([
      [1, 'node model', 'ok'],
      [1, 'model scripted/spans', 'ok'],
      [1, 'node tools', 'open'],
      [1, 'tool wait', 'open'],
      [2, 'node tools', 'ok'],
      [2, 'tool wait', 'ok'],
      [2, 'node model', 'ok'],
      [2, 'model scripted/spans', 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  });
});
