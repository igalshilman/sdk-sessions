import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ContextOverflowError } from '@langchain/core/errors';
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { Annotation, EmptyInputError, InvalidUpdateError, MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ask, messages, spans as langgraphSpans, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { bankDyingIn, objectOf, type Span, until } from './attempt.ts';
import { Teller } from './fakes/langgraph.ts';

const bank = restate.sessionObject({ name: 'langgraph_bank', handlers: {} });
const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const transferTool = (ctx: restate.SessionContext, { suspend = false } = {}) =>
  tool(
    async (move, { toolCall }) => {
      const idempotencyKey = `${ctx.key}:${toolCall!.id}`;
      const call = () => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
      return suspend ? ctx.suspendable(call) : call();
    },
    {
      name: 'transfer',
      description: 'Move money between accounts.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
    },
  );

class CountingTeller extends Teller {
  readonly asked: string[] = [];
  readonly histories: BaseMessage[][] = [];

  override reply(thread: BaseMessage[]) {
    this.asked.push(thread.at(-1)!.text);
    this.histories.push(thread);
    return super.reply(thread);
  }
}

class ScriptedModel extends BaseChatModel {
  readonly #fn: (thread: BaseMessage[], signal?: AbortSignal) => Promise<AIMessage>;

  constructor(fn: (thread: BaseMessage[], signal?: AbortSignal) => Promise<AIMessage>) {
    super({});
    this.#fn = fn;
  }

  override _llmType() {
    return 'scripted';
  }

  override getLsParams(options: this['ParsedCallOptions']) {
    return { ...super.getLsParams(options), ls_provider: 'scripted', ls_model_name: 'test' };
  }

  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(thread: BaseMessage[], options: this['ParsedCallOptions']): Promise<ChatResult> {
    const message = await this.#fn(thread, options.signal);
    return { generations: [{ text: message.text, message }] };
  }
}

function tellerApp(ctx: restate.SessionContext, model: Teller | ScriptedModel, options?: { suspend?: boolean }) {
  const tools = [transferTool(ctx, options)];
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages: thread }) => ({ messages: [await model.bindTools(tools).invoke(thread)] }))
    .addNode('tools', new ToolNode(tools))
    .addEdge('__start__', 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model')
    .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
}

function waitAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    const stop = () => reject(signal?.reason ?? new Error('aborted'));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

describe('ask: turns and retries', () => {
  it('[T-2][T-21][T-25][A-21] answers a new message, stores the thread, and counts the teller turn commits', async () => {
    const model = new CountingTeller({});
    const { object, calls } = bankDyingIn(bank, []);
    let commits = 0;
    const answer = await object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Please move 5 from 1 to 2'), {
      onSync: async () => void commits++,
    }).result;
    expect(answer).toBe('Done: moved 5');
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);
    expect(commits).toBeGreaterThan(0);
    // Stored messages read back in a view and in a handler.
    const stored = await object.read((ctx) => messages(ctx.db));
    expect(stored.map((m) => [m.getType(), m.text])).toEqual([
      ['human', 'Please move 5 from 1 to 2'],
      ['ai', 'On it.'],
      ['tool', 'moved 5'],
      ['ai', 'Done: moved 5'],
    ]);
    expect((await object.run('read', (ctx) => messages(ctx.db)).result).map((m) => m.text)).toEqual(
      stored.map((m) => m.text),
    );
  });

  it('[T-6][T-25] messages() in a handler on a thread never written creates nothing and returns []', async () => {
    const object = objectOf(bank, async () => undefined);
    let commits = 0;
    const found = await object.run('read', (ctx) => messages(ctx.db), { onSync: async () => void commits++ }).result;
    expect(found).toEqual([]);
    expect(commits).toBe(0);
  });

  it('[T-2][T-21][T-22] retries after a kill in the model request and answers once', async () => {
    const inModel = Promise.withResolvers<void>();
    let n = 0;
    const model = new ScriptedModel(async (_thread, signal) => {
      if (++n === 1) {
        inModel.resolve();
        return waitAbort(signal);
      }
      return new AIMessage('recovered');
    });
    const object = objectOf(bank, async () => undefined);
    const first = object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Hello'));
    await inModel.promise;
    first.kill();
    const answer = await object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Hello')).result;
    expect(answer).toBe('recovered');
    const stored = await object.read((ctx) => messages(ctx.db));
    expect(stored.filter((m) => m.getType() === 'human')).toHaveLength(1);
  });

  it('[T-21][T-22][T-23][U-5][A-22] retries after a kill in a tool call: reruns under the same call id without re-asking the model', async () => {
    const model = new CountingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const first = object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    const answer = await object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Please move 5 from 1 to 2'))
      .result;
    expect(answer).toBe('Done: moved 5');
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-2][T-21] retries after the run ended: returns the stored answer without a model request', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Hello')).result;
    const askedBefore = model.asked.length;
    const retried = await object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Hello')).result;
    expect(retried).toBe(first);
    expect(model.asked.length).toBe(askedBefore);
  });

  it('[T-3][T-21] asking the same request id twice in one attempt or across invocations returns the first answer without a second turn', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const [a, b] = await object.run('inv1', async (ctx) => {
      const app = tellerApp(ctx, model);
      return [await ask(ctx, app, 'First'), await ask(ctx, app, 'Ignored second')];
    }).result;
    const c = await object.run('inv2', (ctx) => ask(ctx, tellerApp(ctx, model), 'Ignored third', { requestId: 'inv1' }))
      .result;
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(model.asked).toEqual(['First']);
  });

  it('[T-26][C-10][A-49] a second message after a turn cut off in a tool call answers the open call first so the provider request is valid', async () => {
    const model = new CountingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const cut = object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Please move 5 from 1 to 2'));
    await inTool(1);
    cut.kill();
    const answer = await object.run('inv2', (ctx) => ask(ctx, tellerApp(ctx, model), 'Hello')).result;
    expect(answer).toContain('Ask me');
    const secondRequest = model.histories.at(-1)!;
    const ai = secondRequest.find((m) => m.getType() === 'ai') as AIMessage;
    const toolAnswer = secondRequest.find((m) => ToolMessage.isInstance(m)) as ToolMessage;
    expect(toolAnswer).toBeDefined();
    expect(toolAnswer.tool_call_id).toBe(ai.tool_calls![0]!.id);
    expect(toolAnswer.status).toBe('error');
    expect(secondRequest.indexOf(toolAnswer)).toBeGreaterThan(secondRequest.indexOf(ai));
    expect(secondRequest.indexOf(toolAnswer)).toBeLessThan(secondRequest.findLastIndex((m) => m.getType() === 'human'));
  });

  it('[T-2][T-3][T-21] two different request ids in one invocation both run and survive a crash in the second', async () => {
    const model = new CountingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const run = (ctx: restate.SessionContext) => {
      const app = tellerApp(ctx, model);
      return Promise.resolve()
        .then(() => ask(ctx, app, 'Hello', { requestId: `${ctx.request.id}:1` }))
        .then(async (one) => [
          one,
          await ask(ctx, app, 'Please move 3 from 1 to 2', { requestId: `${ctx.request.id}:2` }),
        ]);
    };
    const first = object.run('inv1', run);
    await inTool(1);
    first.kill();
    const [one, two] = await object.run('inv1', run).result;
    expect(one).toContain('Ask me');
    expect(two).toBe('Done: moved 3');
    expect(model.asked).toEqual(['Hello', 'Please move 3 from 1 to 2', 'moved 3']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-9] keeps threads apart when `thread` is given', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    await object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'In alpha', { thread: 'alpha' })).result;
    await object.run('inv2', (ctx) => ask(ctx, tellerApp(ctx, model), 'In beta', { thread: 'beta' })).result;
    expect((await object.read((ctx) => messages(ctx.db, 'alpha'))).map((m) => m.text)).toContain('In alpha');
    expect((await object.read((ctx) => messages(ctx.db, 'alpha'))).map((m) => m.text)).not.toContain('In beta');
    expect((await object.read((ctx) => messages(ctx.db, 'beta'))).map((m) => m.text)).toContain('In beta');
  });
});

describe('scope and ctx.suspendable', () => {
  it('[U-2][U-4] pauses the run scope during ctx.suspendable in ask, wrapped invoke, and wrapped stream', async () => {
    const observed: Record<string, number[]> = {};
    for (const mode of ['ask', 'invoke', 'stream'] as const) {
      const counts: number[] = [];
      const model = new CountingTeller({});
      const object = objectOf(bank, async () => 'moved 5');
      await object.run(`inv-${mode}`, async (ctx) => {
        const probe = tool(
          async () => {
            counts.push(object.open());
            await ctx.suspendable(async () => {
              counts.push(object.open());
              await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.key}:1` }).transfer({ from: 1, to: 2, amount: 5 });
            });
            counts.push(object.open());
            return 'moved 5';
          },
          {
            name: 'transfer',
            description: 'Move money.',
            schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
          },
        );
        const app = new StateGraph(MessagesAnnotation)
          .addNode('model', async ({ messages: thread }) => ({
            messages: [await model.bindTools([probe]).invoke(thread)],
          }))
          .addNode('tools', new ToolNode([probe]))
          .addEdge('__start__', 'model')
          .addConditionalEdges('model', toolsCondition)
          .addEdge('tools', 'model')
          .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
        if (mode === 'ask') {
          await ask(ctx, app, 'Please move 5 from 1 to 2');
        } else if (mode === 'invoke') {
          await ctx.stoppable((signal) =>
            app.invoke(
              { messages: [new HumanMessage('Please move 5 from 1 to 2')] },
              { configurable: { thread_id: 'main' }, durability: 'sync', signal, callbacks: [langgraphSpans(ctx)] },
            ),
          );
        } else {
          await ctx.stoppable(async (signal) => {
            for await (const chunk of await app.stream(
              { messages: [new HumanMessage('Please move 5 from 1 to 2')] },
              { configurable: { thread_id: 'main' }, durability: 'sync', signal, callbacks: [langgraphSpans(ctx)] },
            )) {
              void chunk;
            }
          });
        }
      }).result;
      observed[mode] = counts;
    }
    expect(observed).toEqual({ ask: [1, 0, 1], invoke: [1, 0, 1], stream: [1, 0, 1] });
  });

  it('[U-4] a concurrent tool is not kept alive while a sibling waits in ctx.suspendable, unless it wraps its own work in ctx.working', async () => {
    for (const wrapped of [false, true]) {
      const waiterReady = Promise.withResolvers<void>();
      const releaseWaiter = Promise.withResolvers<void>();
      const workerChecked = Promise.withResolvers<void>();
      let openDuringWorker = -1;
      const model = new ScriptedModel(async (thread) => {
        if (thread.some((m) => m.getType() === 'tool')) return new AIMessage('done');
        return new AIMessage({
          content: '',
          tool_calls: [
            { id: 'c_wait', name: 'waiter', args: {} },
            { id: 'c_work', name: 'worker', args: {} },
          ],
        });
      });
      const object = objectOf(bank, async () => undefined);
      const doWork = async () => {
        await waiterReady.promise;
        openDuringWorker = object.open();
        workerChecked.resolve();
        releaseWaiter.resolve();
        return 'worked';
      };
      await object.run(`inv-${wrapped}`, (ctx) => {
        const waiter = tool(
          async () =>
            ctx.suspendable(async () => {
              waiterReady.resolve();
              await releaseWaiter.promise;
              return 'waited';
            }),
          { name: 'waiter', description: 'Waits.', schema: z.object({}) },
        );
        const worker = tool(async () => (wrapped ? ctx.working(doWork) : doWork()), {
          name: 'worker',
          description: 'Works.',
          schema: z.object({}),
        });
        const app = new StateGraph(MessagesAnnotation)
          .addNode('model', async ({ messages: thread }) => ({
            messages: [await model.bindTools([waiter, worker]).invoke(thread)],
          }))
          .addNode('tools', new ToolNode([waiter, worker]))
          .addEdge('__start__', 'model')
          .addConditionalEdges('model', toolsCondition)
          .addEdge('tools', 'model')
          .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
        return ask(ctx, app, 'Run both');
      }).result;
      await workerChecked.promise;
      expect(openDuringWorker).toBe(wrapped ? 1 : 0);
    }
  });
});

describe('cancellation, kill, shutdown and unhandled rejections', () => {
  it('[C-2][T-40] cancellation during a model request ends cancelled and ends open spans as aborted', async () => {
    const inModel = Promise.withResolvers<void>();
    const model = new ScriptedModel(async (_thread, signal) => {
      inModel.resolve();
      return waitAbort(signal);
    });
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    const run = object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Hello'), { spans });
    await inModel.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: 'node model', failure: 'aborted' },
      { name: 'model scripted/test', failure: 'aborted' },
    ]);
  });

  it('[C-6][T-40] cancellation during a tool call ends cancelled and ends the tool and node spans as aborted', async () => {
    const model = new CountingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const spans: Span[] = [];
    const run = object.run('inv1', (ctx) => ask(ctx, tellerApp(ctx, model), 'Please move 5 from 1 to 2'), { spans });
    await inTool(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model teller/teller' },
      { name: 'node tools', failure: 'aborted' },
      { name: 'tool transfer', failure: 'aborted' },
    ]);
  });

  it('[C-5][T-40] cancellation during a tool own work ends cancelled and ends the tool and node spans as aborted', async () => {
    const inWork = Promise.withResolvers<void>();
    const model = new ScriptedModel(
      async () => new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'work', args: {} }] }),
    );
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    const run = object.run(
      'inv1',
      (ctx) => {
        const workTool = tool(
          async (_args, { signal }) => {
            inWork.resolve();
            return waitAbort(signal);
          },
          { name: 'work', description: 'Works.', schema: z.object({}) },
        );
        const app = new StateGraph(MessagesAnnotation)
          .addNode('model', async ({ messages: thread }) => ({
            messages: [await model.bindTools([workTool]).invoke(thread)],
          }))
          .addNode('tools', new ToolNode([workTool]))
          .addEdge('__start__', 'model')
          .addConditionalEdges('model', toolsCondition)
          .addEdge('tools', 'model')
          .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
        return ask(ctx, app, 'Work');
      },
      { spans },
    );
    await inWork.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model scripted/test' },
      { name: 'node tools', failure: 'aborted' },
      { name: 'tool work', failure: 'aborted' },
    ]);
  });

  it.each(['kill', 'cancel'] as const)(
    '[S-14] %s in the middle of a step (including a tool that finishes afterwards) leaves no unhandled rejection',
    async (how) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const inWork = Promise.withResolvers<void>();
        const releaseWork = Promise.withResolvers<void>();
        const model = new ScriptedModel(
          async () => new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'stubborn', args: {} }] }),
        );
        const object = objectOf(bank, async () => undefined);
        const run = object.run('inv1', (ctx) => {
          // Ignores signal and resolves after the attempt ends, triggering late putWrites on the closed db.
          const stubborn = tool(
            async () => {
              inWork.resolve();
              await releaseWork.promise;
              return 'late result';
            },
            { name: 'stubborn', description: 'Ignores signal.', schema: z.object({}) },
          );
          const app = new StateGraph(MessagesAnnotation)
            .addNode('model', async ({ messages: thread }) => ({
              messages: [await model.bindTools([stubborn]).invoke(thread)],
            }))
            .addNode('tools', new ToolNode([stubborn]))
            .addEdge('__start__', 'model')
            .addConditionalEdges('model', toolsCondition)
            .addEdge('tools', 'model')
            .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
          return ask(ctx, app, 'Go');
        });
        await inWork.promise;
        if (how === 'kill') run.kill();
        else run.cancel();
        await run.result.catch(() => {});
        releaseWork.resolve();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );
});

describe('terminal errors', () => {
  it('[T-24][A-39] turns GraphRecursionError, InvalidUpdateError, EmptyInputError, and ContextOverflowError into TerminalError', async () => {
    const object = objectOf(bank, async () => undefined);

    // GraphRecursionError
    await expect(
      object.run('rec', (ctx) =>
        ask(
          ctx,
          new StateGraph(MessagesAnnotation)
            .addNode('a', async () => ({ messages: [new AIMessage('loop')] }))
            .addEdge('__start__', 'a')
            .addEdge('a', 'a')
            .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) }),
          'go',
        ),
      ).result,
    ).rejects.toThrow(restate.TerminalError);

    // InvalidUpdateError (two parallel nodes writing one single-value channel)
    const Two = Annotation.Root({
      messages: MessagesAnnotation.spec.messages,
      one: Annotation<number>,
    });
    const invalid = (ctx: restate.SessionContext) =>
      new StateGraph(Two)
        .addNode('a', async () => ({ one: 1 }))
        .addNode('b', async () => ({ one: 2 }))
        .addEdge('__start__', 'a')
        .addEdge('__start__', 'b')
        .compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
    const invalidErr = await object.run('inv-upd', (ctx) => ask(ctx, invalid(ctx), 'go')).result.catch((e) => e);
    expect(invalidErr).toBeInstanceOf(restate.TerminalError);
    expect((invalidErr as Error).message).toBe(new InvalidUpdateError().name);

    // EmptyInputError
    const emptyErr = await object
      .run('empty', (ctx) => {
        const fakeApp = {
          getState: async () => ({ values: {}, tasks: [] }),
          invoke: async () => {
            throw new EmptyInputError('secret provider detail');
          },
        };
        return ask(ctx, fakeApp as unknown as Parameters<typeof ask>[1], 'go');
      })
      .result.catch((e) => e);
    expect(emptyErr).toBeInstanceOf(restate.TerminalError);
    expect((emptyErr as Error).message).toBe('EmptyInputError');

    // ContextOverflowError (without leaking provider text)
    const overflowErr = await object
      .run('overflow', (ctx) =>
        ask(
          ctx,
          tellerApp(
            ctx,
            new ScriptedModel(async () => {
              throw new ContextOverflowError('secret prompt echoed by provider');
            }),
          ),
          'go',
        ),
      )
      .result.catch((e) => e);
    expect(overflowErr).toBeInstanceOf(restate.TerminalError);
    expect((overflowErr as Error).message).toBe('ContextOverflowError');
    expect((overflowErr as Error).message).not.toContain('secret');
  });

  it.each([
    ['status 400', Object.assign(new Error('secret body'), { status: 400 }), '400'],
    ['statusCode 401', Object.assign(new Error('bad key sk-secret'), { statusCode: 401 }), '401'],
    ['response.status 403', Object.assign(new Error('forbidden'), { response: { status: 403 } }), '403'],
    [
      '$metadata.httpStatusCode 404',
      Object.assign(new Error('not found'), { $metadata: { httpStatusCode: 404 } }),
      '404',
    ],
    ['cause status 422', new Error('wrapper', { cause: Object.assign(new Error('secret'), { status: 422 }) }), '422'],
  ])(
    '[T-24] turns non-retryable 4xx (%s) into a TerminalError with the status and no provider text',
    async (_label, thrown, code) => {
      const object = objectOf(bank, async () => undefined);
      const err = await object
        .run(`ref-${code}`, (ctx) =>
          ask(
            ctx,
            tellerApp(
              ctx,
              new ScriptedModel(async () => {
                throw thrown;
              }),
            ),
            'go',
          ),
        )
        .result.catch((e) => e);
      expect(err).toBeInstanceOf(restate.TerminalError);
      expect((err as Error).message).toContain(code);
      expect((err as Error).message).not.toContain('secret');
    },
  );

  it.each([
    ['408', Object.assign(new Error('timeout'), { status: 408 })],
    ['409', Object.assign(new Error('conflict'), { status: 409 })],
    ['425', Object.assign(new Error('too early'), { status: 425 })],
    ['429', Object.assign(new Error('rate limit'), { status: 429 })],
    ['500', Object.assign(new Error('server error'), { status: 500 })],
    ['503', Object.assign(new Error('unavailable'), { status: 503 })],
    ['network error', new Error('ECONNRESET')],
  ])('[T-24] leaves %s retryable (not a TerminalError)', async (label, thrown) => {
    const object = objectOf(bank, async () => undefined);
    const err = await object
      .run(`ret-${label}`, (ctx) =>
        ask(
          ctx,
          tellerApp(
            ctx,
            new ScriptedModel(async () => {
              throw thrown;
            }),
          ),
          'go',
        ),
      )
      .result.catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(restate.TerminalError);
  });

  it('[T-24] passes an existing TerminalError through unchanged', async () => {
    const object = objectOf(bank, async () => undefined);
    const original = new restate.TerminalError('mine', { errorCode: 418 });
    const err = await object
      .run('pass', (ctx) =>
        ask(
          ctx,
          tellerApp(
            ctx,
            new ScriptedModel(async () => {
              throw original;
            }),
          ),
          'go',
        ),
      )
      .result.catch((e) => e);
    expect(err).toBe(original);
  });
});

async function tellerRun(withSpans: boolean) {
  const model = new CountingTeller({});
  const { object, calls, keptInTool } = bankDyingIn(bank, []);
  const spans: Span[] = [];
  let commits = 0;
  const answer = await object.run(
    'inv1',
    (ctx) =>
      ctx.stoppable(async (signal) => {
        const app = tellerApp(ctx, model);
        const res = await app.invoke(
          { messages: [new HumanMessage({ id: ctx.request.id, content: 'Please move 5 from 1 to 2' })] },
          {
            configurable: { thread_id: 'main' },
            durability: 'sync',
            signal,
            ...(withSpans ? { callbacks: [langgraphSpans(ctx, signal)] } : {}),
          },
        );
        return res.messages.at(-1)!.text;
      }),
    { spans, onSync: async () => void commits++ },
  ).result;
  return {
    answer,
    asked: model.asked,
    calls: calls.map(([n, c]) => [n, c.idempotencyKey]),
    keptInTool,
    commits,
    spanCount: spans.length,
  };
}

describe('spans', () => {
  it('[T-40][A-24] records node, model and tool spans in order, nested under an outer span', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run(
      'inv1',
      (ctx) => ctx.span('outer', () => ask(ctx, tellerApp(ctx, model), 'Please move 5 from 1 to 2')),
      { spans },
    ).result;
    expect(answer).toBe('Done: moved 5');
    expect(spans).toEqual([
      { name: 'outer' },
      { name: 'node model', parent: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
      { name: 'node tools', parent: 'outer' },
      { name: 'tool transfer', parent: 'outer' },
      { name: 'node model', parent: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
    ]);
  });

  it('[T-40] ends a failed step span with the error message bounded to 1000 characters', async () => {
    const long = 'x'.repeat(1500);
    const object = objectOf(bank, async () => undefined);
    const spans: Span[] = [];
    await object
      .run(
        'inv1',
        (ctx) =>
          ask(
            ctx,
            tellerApp(
              ctx,
              new ScriptedModel(async () => {
                throw new Error(long);
              }),
            ),
            'go',
          ),
        { spans },
      )
      .result.catch(() => {});
    expect(spans).toHaveLength(2);
    expect(spans[1]!.name).toBe('model scripted/test');
    expect(spans[1]!.failure).toBe(`${'x'.repeat(1000)}…`);
  });

  it('[T-40] runs the same turn with and without spans(ctx): same requests, calls, scopes, commits, and answer', async () => {
    const withSpans = await tellerRun(true);
    const withoutSpans = await tellerRun(false);
    expect(withSpans.spanCount).toBe(6);
    expect(withoutSpans.spanCount).toBe(0);
    const { spanCount: _a, ...restWith } = withSpans;
    const { spanCount: _b, ...restWithout } = withoutSpans;
    expect(restWith).toEqual(restWithout);
  });
});

// Ensure `until` is available if needed and no unused imports remain.
void until;
