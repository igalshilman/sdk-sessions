// Edges of withLangGraph: what `ask` finds under an id when the thread holds
// more than its own turns (a turn run by the author's own invoke, a message
// another kind holds the id of, a human message a node adds), and what the
// keep-alive callbacks do once their closure ended (the order the spans end
// in, and a tool that runs on after it).
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { type SqlCheckpointSaver, withLangGraph } from '@restatedev/agents/langgraph';
import { Teller } from './fakes/langgraph.ts';
import { bankDyingIn, endOf, objectOf, type Span } from './attempt.ts';

const bank = restate.sessionObject({ name: 'langgraph_edges', handlers: {} });

/** The teller's tool: moves money through the bank, under the examples' key: the session's key and the call id. */
const transfer = (ctx: restate.SessionContext) =>
  tool(
    async (args, { toolCall }) =>
      ctx.rpc<string>({
        service: 'books',
        key: 'main',
        handler: 'transfer',
        input: args,
        idempotencyKey: `${ctx.key}:${toolCall!.id}`,
      }),
    {
      name: 'transfer',
      description: 'Move money.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
    },
  );

/** A graph of `model` and `tools` (by default the teller's `transfer`), until the model answers; `before` runs first. */
function graphOf(
  model: Teller,
  tools: ConstructorParameters<typeof ToolNode>[0],
  checkpointer: SqlCheckpointSaver,
  before?: () => { messages: BaseMessage[] },
) {
  const graph = new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
    .addNode('tools', new ToolNode(tools))
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model');
  if (before === undefined) return graph.addEdge(START, 'model').compile({ checkpointer });
  return graph.addNode('before', before).addEdge(START, 'before').addEdge('before', 'model').compile({ checkpointer });
}

const HELLO = 'Ask me to "move 5 from 1 to 2", or to "audit" the books.';

describe("withLangGraph: the examples' tool key", () => {
  it("[U-5][T-3] a run another invocation left in the tool's call, resumed by the next under the same request id: the call is made again under the same key, and reaches one callee invocation", async () => {
    const model = new Teller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const langgraph = withLangGraph({ app: (ctx, checkpointer) => graphOf(model, [transfer(ctx)], checkpointer) });
    const chat = (ctx: restate.SessionContext) =>
      langgraph(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'order-7' }));
    const left = object.run('inv1', chat);
    await inTool(1);
    left.kill();
    expect(await object.run('inv2', chat).result).toBe('Done: moved 5');
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map(([, call]) => call.idempotencyKey)).size).toBe(1);
  });
});

describe('withLangGraph: ask, on a thread with more than its own turns', () => {
  it("[T-21] finds the answer of a turn the author's own invoke ran, though a later ask answered an older turn's open call ahead of its message", async () => {
    const model = new Teller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const langgraph = withLangGraph({ app: (ctx, checkpointer) => graphOf(model, [transfer(ctx)], checkpointer) });
    // r1, cut off in its tool call and never retried: its call stays open.
    const left = object.run('r1', (ctx) => langgraph(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    left.kill();
    // r2, through the author's own invoke, which answers no open call: it completes.
    await object.run('r2', (ctx) =>
      langgraph(ctx, ({ app, config }) =>
        app.invoke({ messages: [new HumanMessage({ id: 'r2', content: 'Hello' })] }, config),
      ),
    ).result;
    // r3 through ask: the open call of r1 is answered ahead of its message.
    expect(await object.run('r3', (ctx) => langgraph(ctx, ({ ask }) => ask('Hi'))).result).toBe(HELLO);
    // r2's id again: the answer of r2's own run.
    expect(await object.run('r4', (ctx) => langgraph(ctx, ({ ask }) => ask('Hello', { requestId: 'r2' }))).result).toBe(
      HELLO,
    );
  });

  it("[T-21] keeps a turn's real last message, a tool message answering an earlier turn's call (an approval split across turns), as its answer", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    /** Turn 1 asks for an approval and ends with its call open; turn 2's node answers that call, and ends. */
    const langgraph = withLangGraph({
      app: (_ctx, checkpointer) =>
        new StateGraph(MessagesAnnotation)
          .addNode('step', async ({ messages }) => {
            const open = messages.findLast((m) => m.getType() === 'ai') as AIMessage | undefined;
            if (open?.tool_calls?.length && !messages.some((m) => m.getType() === 'tool')) {
              return {
                messages: [new ToolMessage({ tool_call_id: open.tool_calls[0]!.id!, content: 'approved result' })],
              };
            }
            return {
              messages: [new AIMessage({ content: '', tool_calls: [{ id: 'tc1', name: 'approve', args: {} }] })],
            };
          })
          .addEdge(START, 'step')
          .compile({ checkpointer }),
    });
    await object.run('t1', (ctx) => langgraph(ctx, ({ ask }) => ask('Move 5, once approved'))).result;
    // Turn 2, through the author's own invoke: its node's tool message is its answer.
    await object.run('t2', (ctx) =>
      langgraph(ctx, ({ app, config }) =>
        app.invoke({ messages: [new HumanMessage({ id: 't2', content: 'Approved' })] }, config),
      ),
    ).result;
    expect(
      await object.run('t3', (ctx) => langgraph(ctx, ({ ask }) => ask('Approved', { requestId: 't2' }))).result,
    ).toBe('approved result');
  });

  it('[T-21] takes an id another kind of message of the thread holds for a new message: asks it', async () => {
    const model = new Teller({});
    const object = objectOf(bank, async () => 'moved 5');
    const langgraph = withLangGraph({ app: (ctx, checkpointer) => graphOf(model, [transfer(ctx)], checkpointer) });
    await object.run('inv1', (ctx) => langgraph(ctx, ({ ask }) => ask('Hello'))).result;
    const replyId = await object.read((ctx) =>
      langgraph(ctx, async ({ messages }) => (await messages()).find((m) => m.getType() === 'ai')!.id!),
    );
    expect(
      await object.run('inv2', (ctx) =>
        langgraph(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: replyId })),
      ).result,
    ).toBe('Done: moved 5');
  });

  it('[T-21] a node that adds a human message during the turn, cut off after it: the retry does not resume the run, and returns the request itself', async () => {
    const model = new Teller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const langgraph = withLangGraph({
      app: (ctx, checkpointer) =>
        graphOf(model, [transfer(ctx)], checkpointer, () => ({
          messages: [new HumanMessage('Please move 5 from 1 to 2, as the user asked')],
        })),
    });
    const chat = (ctx: restate.SessionContext) => langgraph(ctx, ({ ask }) => ask('Move it'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    // `ask` tells a turn by its human message: the node's comes after the request's, so the run reads as ended.
    expect(await object.run('inv1', chat).result).toBe('Move it');
    expect(calls).toHaveLength(1);
  });
});

/** A teller whose reply to "audit" calls the tool `audit`. */
const auditing = (ms: number, after: () => Promise<void>) =>
  tool(
    async () => {
      // Ignores the signal of its config: runs on after the turn ended.
      await sleep(ms);
      await after();
      return 'audited';
    },
    { name: 'audit', description: 'Audit the books.', schema: z.object({}) },
  );

describe('withLangGraph: the callbacks once the closure ended', () => {
  it('[T-40][T-5] ends the spans a run left open (a run the closure did not wait for) before the span the closure runs in ends', async () => {
    const model = new Teller({});
    const object = objectOf(bank, async () => 'moved 5');
    const langgraph = withLangGraph({
      app: (_ctx, checkpointer) => graphOf(model, [auditing(300, async () => {})], checkpointer),
    });
    const spans: Span[] = [];
    await object.run(
      'inv1',
      (ctx) =>
        ctx.span('outer', () =>
          langgraph(ctx, async ({ app, config }) => {
            // Not awaited: the closure returns once the tool runs.
            void app.invoke({ messages: [new HumanMessage('audit')] }, config).catch(() => undefined);
            await sleep(100);
          }),
        ),
      { spans },
    ).result;
    const outer = spans.find((s) => s.name === 'outer')!;
    const left = spans.filter((s) => s.failure === 'not ended');
    expect(left.map((s) => s.name)).toEqual(['node tools', 'tool audit']);
    for (const span of left) expect(endOf(span)).toBeLessThan(endOf(outer)!);
  });

  it('[T-40][T-5] opens no scope and no span for a run a tool starts after the closure ended', async () => {
    const opened: number[] = [];
    const object = objectOf(bank, async () => 'moved 5');
    /** The teller, noting the attempt's open scopes at each request. */
    class Noting extends Teller {
      override reply(messages: BaseMessage[]) {
        opened.push(object.open());
        return super.reply(messages);
      }
    }
    const model = new Noting({});
    const done = Promise.withResolvers<void>();
    let afterwards: { open: number; spans: string[] } | undefined;
    const spans: Span[] = [];
    const langgraph = withLangGraph({
      app: (_ctx, checkpointer) =>
        graphOf(
          model,
          [
            auditing(200, async () => {
              // A child run, with the tool run's callbacks, after the closure ended.
              await model.invoke([new HumanMessage('Hello')]);
              afterwards = { open: object.open(), spans: spans.map((s) => s.name) };
              done.resolve();
            }),
          ],
          checkpointer,
        ),
    });
    const run = object.run(
      'inv1',
      async (ctx) => {
        await langgraph(ctx, ({ ask }) => ask('audit')).catch(() => undefined);
        // The handler goes on after the cancelled turn, while the tool runs on.
        await done.promise;
        return 'after';
      },
      { spans },
    );
    await sleep(50);
    run.cancel();
    await run.result.catch(() => undefined);
    // The turn's request was kept alive; the one the tool made after the closure ended is not.
    expect(opened).toEqual([1, 0]);
    expect(afterwards?.open).toBe(0);
    expect(afterwards?.spans.filter((name) => name === 'model teller/teller')).toHaveLength(1);
  });
});
