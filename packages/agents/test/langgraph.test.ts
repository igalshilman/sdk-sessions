// LangGraph natively on a plain session object, with only the integration's
// entry (@restatedev/agents/langgraph): a run whose attempt dies in
// a tool call is resumed by the next attempt of the same invocation from its
// last checkpoint, without asking the model again for the stored reply, and
// the tool's call to another object carries the same idempotency key both
// times. A second message continues the thread; a view reads it back.
// `withLangGraph` does it for each invocation's closure: it keeps the run
// alive, stops it on a cancellation, releases its scopes, makes LangGraph's
// own repeatable errors terminal, and reads the thread without running it.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { ContextOverflowError } from '@langchain/core/errors';
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { Annotation, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { createReactAgent, ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import {
  KeepRunAlive,
  type LangGraph,
  SqlCheckpointSaver,
  terminalOf,
  withLangGraph,
} from '@restatedev/agents/langgraph';
import { markModelRequestError } from '../src/langgraph/errors.ts';
import { Teller } from './fakes/langgraph.ts';
import { bankDyingIn, objectOf, type Span } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'langgraph_bank', handlers: {} });

/** The teller, counting the model's requests: the text of each request's last message. */
class CountingTeller extends Teller {
  readonly asked: string[] = [];
  /** The attempt's open `ctx.working` scopes at each request. */
  readonly kept: number[] = [];
  open: () => number = () => 0;
  override reply(messages: BaseMessage[]) {
    this.asked.push(messages.at(-1)!.text);
    this.kept.push(this.open());
    return super.reply(messages);
  }
}

/** A message of a model request, as `RecordingTeller` notes it. */
interface Noted {
  type: string;
  text: string;
  /** An AI message's tool call ids. */
  calls: string[];
  /** A tool message's call id, and its status. */
  answers?: string;
  status?: string;
}

/** The teller, noting each request it gets in full. */
class RecordingTeller extends Teller {
  readonly requests: Noted[][] = [];
  override reply(messages: BaseMessage[]) {
    this.requests.push(
      messages.map((m) => ({
        type: m.getType(),
        text: m.text,
        calls: ((m as AIMessage).tool_calls ?? []).map((c) => c.id!),
        ...(ToolMessage.isInstance(m) && { answers: m.tool_call_id, status: m.status }),
      })),
    );
    return super.reply(messages);
  }
}

/** The tool calls of `request` that no tool message answers. */
const unanswered = (request: Noted[]) => {
  const answered = new Set(request.flatMap((m) => (m.answers === undefined ? [] : [m.answers])));
  return request.flatMap((m) => m.calls).filter((id) => !answered.has(id));
};

/** An error of the shape a provider's SDK throws, as LangChain's `ChatOpenAI` passes it on: `message`, and `fields`. */
const shaped = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);

/** An AWS SDK v3 service error (`ServiceException` of `@smithy/smithy-client`): its status in `$metadata`. */
const aws = (name: string, status: number) =>
  Object.assign(new Error(`${name}: the request was not accepted`), {
    name,
    $fault: status < 500 ? 'client' : 'server',
    $metadata: { httpStatusCode: status, requestId: 'r-1', attempts: 1, totalRetryDelay: 0 },
  });
/** The message of the TerminalError of a model request refused with `status`. */
const refused = (status: number) => `the model request was refused (${status})`;

/** The teller's tool: moves money through `books`, under the example's idempotency key. */
const transfer = (ctx: Pick<restate.SessionContext, 'rpc' | 'request'>) =>
  tool(
    async (args, { toolCall }) =>
      ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${toolCall!.id}` }).transfer(args),
    {
      name: 'transfer',
      description: 'Move money.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
    },
  );

/** The graph: the model, and the tools it calls, until it answers. Its tool calls through `ctx`. */
function graphOf(ctx: Pick<restate.SessionContext, 'rpc' | 'request'>, model: Teller) {
  const tools = [transfer(ctx)];
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
    .addNode('tools', new ToolNode(tools))
    .addEdge('__start__', 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model');
}

const THREAD = { configurable: { thread_id: 'main' } };

/** A run of the graph for `message`, once per invocation, with the pieces (`SqlCheckpointSaver`, `KeepRunAlive`, `terminalOf`). */
async function turn(ctx: restate.SessionContext, message: string, model: Teller) {
  const app = graphOf(ctx, model).compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
  const kept = new KeepRunAlive(ctx);
  const config = { ...THREAD, durability: 'sync' as const, callbacks: [kept] };
  // This invocation's message is in the thread if an earlier attempt gave it: its run is resumed, or done.
  const state = await app.getState(config);
  const messages = (state.values.messages ?? []) as BaseMessage[];
  const asked = messages.some((m) => m.id === ctx.request.id);
  try {
    if (asked && state.tasks.length === 0) return messages.at(-1)!.text;
    const input = asked ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
    const done = await app.invoke(input, config);
    return done.messages.at(-1)!.text;
  } catch (error) {
    throw terminalOf(error) ?? error;
  } finally {
    kept.releaseAll();
  }
}

/** The thread's messages, read through LangGraph in a view. */
async function history(ctx: restate.ViewContext) {
  const saver = new SqlCheckpointSaver(ctx.db);
  const state = await graphOf(ctx, new Teller({})).compile({ checkpointer: saver }).getState(THREAD);
  return ((state.values.messages ?? []) as BaseMessage[]).map((m) => `${m.getType()}: ${m.text}`);
}

/** A teller whose request waits until its signal aborts: what that signal was, once it aborted. */
class WaitingTeller extends Teller {
  readonly started = Promise.withResolvers<void>();
  aborted: unknown;
  override async _generate(_messages: BaseMessage[], options?: this['ParsedCallOptions']): Promise<ChatResult> {
    this.started.resolve();
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject((this.aborted = options.signal!.reason)), { once: true });
    });
  }
}

/** A teller whose request never settles: it ignores its signal. */
class HangingTeller extends Teller {
  readonly started = Promise.withResolvers<void>();
  override async _generate(): Promise<ChatResult> {
    this.started.resolve();
    return new Promise(() => {});
  }
}

/** `withLangGraph` on the test's graph, with `model`. */
const tellerOf = (model: Teller) =>
  withLangGraph({ app: (ctx, checkpointer) => graphOf(ctx, model).compile({ checkpointer }) });

/** `withLangGraph` on a prebuilt agent (`createReactAgent`), with `model`: the agent takes the checkpointer as it is made. */
const agentOf = (model: Teller) =>
  withLangGraph({
    app: (ctx, checkpointer) => createReactAgent({ llm: model, tools: [transfer(ctx)], checkpointer }),
  });

/** The thread's messages, as the example's history maps them, read through `teller`'s closure. */
const historyOf = (teller: ReturnType<typeof tellerOf>) => (ctx: restate.ViewContext) =>
  teller(ctx, async ({ messages }) => (await messages()).map((m) => `${m.getType()}: ${m.text}`));

/** An app of a graph of one node, `step`, compiled with `checkpointer`. */
const stepping = (step: () => Promise<{ messages: BaseMessage[] }>) => (checkpointer: SqlCheckpointSaver) =>
  new StateGraph(MessagesAnnotation).addNode('step', step).addEdge(START, 'step').compile({ checkpointer });

describe('withLangGraph', () => {
  it('[U-7][A-24] keeps model requests and tools alive, and the thread is stored', async () => {
    const model = new CountingTeller({});
    const { object, calls, keptInTool } = bankDyingIn(bank, []);
    model.open = () => object.open();
    const teller = tellerOf(model);
    expect(await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result).toBe(
      'Done: moved 5',
    );
    expect(model.kept).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    expect(keptInTool).toEqual([1]);
    expect(object.open()).toBe(0);
    expect((await object.read(history)).at(-1)).toBe('ai: Done: moved 5');
  });

  it('[T-2][T-8][T-21][T-22][T-23][A-21][A-22] resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it', async () => {
    const model = new CountingTeller({});
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    model.open = () => object.open();
    const teller = tellerOf(model);
    const chat = (ctx: restate.SessionContext, message: string) => teller(ctx, ({ ask }) => ask(message));
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Please move 5 from 1 to 2']);
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    // Asked once for the prompt, and once for the tool's result: not again for the stored reply.
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(calls[0]![1].idempotencyKey).toMatch(/^inv1:call_/);
    expect(model.kept).toEqual([1, 1]);
    expect(keptInTool).toEqual([1, 1]);
    // A retry after the answer answers again from the thread, without the model.
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(model.asked).toHaveLength(2);
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    expect(await object.read(historyOf(teller))).toEqual([
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: moved 5',
      'ai: Done: moved 5',
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('[T-1][T-19] builds the app for each invocation, with its own context: a tool of one is not in the next', async () => {
    const model = new CountingTeller({});
    const { object, calls } = bankDyingIn(bank, []);
    const built: { ctx: restate.SessionContext; app: unknown }[] = [];
    const teller = withLangGraph({
      app: (ctx, checkpointer) => {
        const app = graphOf(ctx, model).compile({ checkpointer });
        built.push({ ctx, app });
        return app;
      },
    });
    const seen: unknown[] = [];
    for (const id of ['inv1', 'inv2']) {
      await object.run(id, (ctx) =>
        teller(ctx, ({ app, ask }) => {
          seen.push(app);
          return ask('Please move 5 from 1 to 2');
        }),
      ).result;
    }
    expect(built).toHaveLength(2);
    expect(built[1]!.app).not.toBe(built[0]!.app);
    expect(built[1]!.ctx).not.toBe(built[0]!.ctx);
    expect(seen).toEqual([built[0]!.app, built[1]!.app]);
    // Each invocation's tool called with its own request id.
    expect(calls.map(([, call]) => call.idempotencyKey!.split(':')[0])).toEqual(['inv1', 'inv2']);
  });

  it("[T-2][T-3] a second ask under the same request id returns the first's answer, asks nothing and stores nothing; under another id it is a second turn", async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    const answers = await object.run('inv1', (ctx) =>
      teller(ctx, async ({ ask }) => [
        await ask('Hello'),
        await ask('Hello again'),
        await ask('Please move 5 from 1 to 2', { requestId: 'inv1:two' }),
        await ask('Please move 5 from 1 to 2', { requestId: 'inv1:two' }),
      ]),
    ).result;
    expect(answers).toEqual([
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'Done: moved 5',
      'Done: moved 5',
    ]);
    expect(model.asked).toEqual(['Hello', 'Please move 5 from 1 to 2', 'moved 5']);
    expect(await object.read(historyOf(teller))).toEqual([
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: moved 5',
      'ai: Done: moved 5',
    ]);
    const ids = await object.read((ctx) => teller(ctx, async ({ messages }) => (await messages()).map((m) => m.id)));
    expect(ids[0]).toBe('inv1');
    expect(ids[2]).toBe('inv1:two');
  });

  it("[T-3][T-21][T-23] a crash during the second of two asks, in its tool's call: the retry gets the first's stored answer without a model request, and the second's run resumes and completes once", async () => {
    const model = new CountingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const both = (ctx: restate.SessionContext) =>
      teller(ctx, async ({ ask }) => [
        await ask('Hello', { requestId: 'one' }),
        await ask('Please move 5 from 1 to 2', { requestId: 'two' }),
      ]);
    const first = object.run('inv1', both);
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Hello', 'Please move 5 from 1 to 2']);
    expect(await object.run('inv1', both).result).toEqual([
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'Done: moved 5',
    ]);
    expect(model.asked).toEqual(['Hello', 'Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-3] two asks made at once under different ids: two runs from the same checkpoint, each answered, and the thread keeps the run that stored last', async () => {
    const model = new CountingTeller({});
    const { object, calls } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    const answers = await object.run('inv1', (ctx) =>
      teller(ctx, ({ ask }) =>
        Promise.all([ask('Hello', { requestId: 'a' }), ask('Please move 5 from 1 to 2', { requestId: 'b' })]),
      ),
    ).result;
    expect(answers).toEqual(['Ask me to "move 5 from 1 to 2", or to "audit" the books.', 'Done: moved 5']);
    expect(model.asked).toEqual(['Hello', 'Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);
    // The first run's message and answer are not in the thread: the second run, from the same checkpoint, stored last.
    expect(await object.read(historyOf(teller))).toEqual([
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: moved 5',
      'ai: Done: moved 5',
    ]);
  });

  it('[T-3][T-21] an explicit id whose run another invocation left cut off in a tool call, asked again by the next invocation: LangGraph resumes the run, and it answers', async () => {
    const model = new CountingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const chat = (ctx: restate.SessionContext) =>
      teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'order-7' }));
    const left = object.run('inv1', chat);
    await inTool(1);
    left.kill();
    expect(await object.run('inv2', chat).result).toBe('Done: moved 5');
    // The cut-off call runs again under its call id; a key built from the invocation id, as this file's tool's is,
    // differs between the two invocations (the examples build theirs from the session's key: langgraph-edges).
    expect(calls.map(([, c]) => c.idempotencyKey!.split(':')[0])).toEqual(['inv1', 'inv2']);
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
  });

  it.each([
    ['cancelled in its model request', 'the message itself', [] as number[]],
    ['left in its tool call', "the cut-off call's error answer", [1]],
  ])(
    '[T-3][T-21] an id whose run never ended and that another message followed (%s): ask under it returns, without running, the last message before the next one: %s',
    async (how, _what, dying) => {
      const model = how.startsWith('cancelled') ? new WaitingTeller({}) : new CountingTeller({});
      const { object, inTool } = bankDyingIn(bank, dying);
      const teller = tellerOf(model);
      const first = object.run('inv1', (ctx) =>
        teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'order-7' })),
      );
      await (model instanceof WaitingTeller ? model.started.promise : inTool(1));
      first.cancel();
      await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
      const next = tellerOf(new CountingTeller({}));
      expect(await object.run('inv2', (ctx) => next(ctx, ({ ask }) => ask('Hello'))).result).toBe(
        'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      );
      const again = await object.run('inv3', (ctx) =>
        next(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'order-7' })),
      ).result;
      expect(again).toBe(
        model instanceof WaitingTeller
          ? 'Please move 5 from 1 to 2'
          : 'This tool call was cancelled before it finished.',
      );
    },
  );

  it('[T-3] an id that differs between attempts: the retry does not find the cut-off message and asks it again, after an error answer to its open call', async () => {
    const model = new RecordingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    let n = 0;
    const chat = (ctx: restate.SessionContext) =>
      teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: `random-${++n}` }));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).not.toBe(calls[0]![1].idempotencyKey);
    const said = await object.read(historyOf(teller));
    expect(said.filter((m) => m === 'human: Please move 5 from 1 to 2')).toHaveLength(2);
    expect(said).toContain('tool: This tool call was cancelled before it finished.');
  });

  it("[C-2][A-23] stops a model request on a cancellation through the config's signal", async () => {
    const model = new WaitingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const run = object.run('inv1', (ctx) => tellerOf(model)(ctx, ({ ask }) => ask('Hello')));
    await model.started.promise;
    expect(object.open()).toBe(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(model.aborted).toBeInstanceOf(restate.CancelledError);
    expect(object.open()).toBe(0);
    // The history holds the cancelled message with no reply.
    expect(await object.read(historyOf(tellerOf(model)))).toEqual(['human: Hello']);
  });

  it('[T-5] releases the scopes still open when the work throws', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let during = 0;
    const run = object.run('inv1', (ctx) =>
      tellerOf(new Teller({}))(ctx, async ({ config }) => {
        // A model request starts, as LangChain reports it, and reports no end.
        config.callbacks[0]!.handleChatModelStart({}, [], 'run1');
        during = object.open();
        throw new Error('the work failed');
      }),
    );
    await expect(run.result).rejects.toThrow('the work failed');
    expect(during).toBe(1);
    expect(object.open()).toBe(0);
  });

  it("[T-24] ends a run LangGraph's runtime fails as a retry would again with a TerminalError, in the author's own invoke", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const run = object.run('inv1', (ctx) =>
      tellerOf(new Teller({}))(ctx, ({ app, config }) =>
        app.invoke(
          { messages: [new HumanMessage({ id: ctx.request.id, content: 'Please move 5 from 1 to 2' })] },
          { ...config, recursionLimit: 1 },
        ),
      ),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/recursion limit/);
  });

  describe("ends a run with a TerminalError for LangGraph's own errors a retry meets again, and only those", () => {
    /** An app `withLangGraph` takes. */
    type App = ReturnType<Parameters<typeof withLangGraph>[0]['app']>;
    /** A run of the app `compile` makes, in the closure's own invoke with `input`: how the invocation ended. */
    const ended = (
      compile: (checkpointer: SqlCheckpointSaver) => App,
      input: { messages: BaseMessage[] } | null = { messages: [new HumanMessage('Hello')] },
    ) => {
      const one = withLangGraph({ app: (_ctx, checkpointer) => compile(checkpointer) });
      const object = objectOf(bank, async () => 'moved 5');
      return object.run('inv1', (ctx) => one(ctx, ({ app, config }) => app.invoke(input, config))).result;
    };

    it('[T-24] an invalid update (InvalidUpdateError): two nodes writing one value in a step', async () => {
      const State = Annotation.Root({ ...MessagesAnnotation.spec, v: Annotation<string> });
      const failed = ended((checkpointer) =>
        new StateGraph(State)
          .addNode('a', () => ({ v: 'a' }))
          .addNode('b', () => ({ v: 'b' }))
          .addEdge(START, 'a')
          .addEdge(START, 'b')
          .compile({ checkpointer }),
      );
      await expect(failed).rejects.toBeInstanceOf(restate.TerminalError);
      await expect(failed).rejects.toThrow(/invalid state update/);
    });

    it('[T-24] no input (EmptyInputError)', async () => {
      const failed = ended(
        stepping(async () => ({ messages: [] })),
        null,
      );
      await expect(failed).rejects.toBeInstanceOf(restate.TerminalError);
      await expect(failed).rejects.toThrow(/no input/);
    });

    it('[T-24] not an error a node throws: it stays retryable', async () => {
      const failed = ended(
        stepping(async () => {
          throw new Error('the node failed');
        }),
      );
      await expect(failed).rejects.toThrow('the node failed');
      await expect(failed).rejects.not.toBeInstanceOf(restate.TerminalError);
    });

    it.each([
      ['a 401 (an expired token)', 401],
      ['a 404 (a record not there yet)', 404],
      ['a 499', 499],
    ])(
      '[T-24] not a node’s own HTTP error with %s, nor a tool’s called in a node: only a model request’s refusal is terminal',
      async (_what, status) => {
        const own = () => shaped(`${status} from the node's own client`, { status });
        const lookup = tool(
          async () => {
            throw own();
          },
          { name: 'lookup', description: 'Looks up.', schema: z.object({}) },
        );
        for (const failed of [
          ended(
            stepping(async () => {
              throw own();
            }),
          ),
          ended(
            stepping(async () => {
              await lookup.invoke({});
              return { messages: [] };
            }),
          ),
        ]) {
          await expect(failed).rejects.toThrow(`${status} from the node's own client`);
          await expect(failed).rejects.not.toBeInstanceOf(restate.TerminalError);
        }
      },
    );

    it('[T-24] a TerminalError passes through unchanged, its code and metadata kept, whatever status it carries', async () => {
      const terminal = Object.assign(
        new restate.TerminalError('the order is gone', { errorCode: 410, metadata: { order: '7' } }),
        { status: 400 },
      );
      const failed = ended(
        stepping(async () => {
          throw terminal;
        }),
      );
      await expect(failed).rejects.toBe(terminal);
    });

    it('[T-24] a node that catches the model request’s refusal and throws an error of its own whose cause it is: terminal', async () => {
      class Refusing extends Teller {
        override async _generate(): Promise<ChatResult> {
          throw shaped('401 Incorrect API key provided.', { status: 401 });
        }
      }
      const model = new Refusing({});
      const failed = ended(
        stepping(async () => {
          try {
            return { messages: [await model.invoke('Hello')] };
          } catch (error) {
            throw new Error('the node could not ask the model', { cause: error });
          }
        }),
      );
      await expect(failed).rejects.toBeInstanceOf(restate.TerminalError);
      await expect(failed).rejects.toThrow('the model request was refused (401)');
    });

    it('[T-24] not an error a tool throws: it stays retryable', async () => {
      const failing = tool(
        async () => {
          throw new Error('the tool failed');
        },
        { name: 'failing', description: 'Fails.', schema: z.object({}) },
      );
      const failed = ended(
        stepping(async () => {
          await failing.invoke({});
          return { messages: [] };
        }),
      );
      await expect(failed).rejects.toThrow('the tool failed');
      await expect(failed).rejects.not.toBeInstanceOf(restate.TerminalError);
    });
  });

  describe('ends a turn whose model request the provider refused, as it would refuse it again, with a TerminalError; a refusal that says try again later stays retryable', () => {
    /** A teller whose first request fails with `error`; the next ones answer. */
    class Refused extends RecordingTeller {
      readonly error: unknown;
      constructor(error: unknown) {
        super({});
        this.error = error;
      }
      override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        const first = this.requests.length === 0;
        const message = this.reply(messages);
        if (first) throw this.error;
        return { generations: [{ text: message.text, message }] };
      }
    }
    /** The first turn, failing with `refusal`: how it ended, the model's requests, the thread, and the next turn. */
    const turns = async (refusal: unknown) => {
      const model = new Refused(refusal);
      const object = objectOf(bank, async () => 'moved 5');
      const teller = tellerOf(model);
      const spans: Span[] = [];
      const failed = (await object
        .run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello')), { spans })
        .result.catch((e: unknown) => e)) as Error;
      const thread = await object.read(historyOf(teller));
      const requests = model.requests.length;
      const next = await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Hello again'))).result;
      const humans = model.requests
        .at(-1)!
        .filter((m) => m.type === 'human')
        .map((m) => m.text);
      return { failed, requests, thread, next, humans, spans };
    };

    it.each([
      ['400', shaped("400 Invalid value: 'foo'.", { status: 400, code: 'invalid_request_error' }), refused(400)],
      [
        '401, a wrong key',
        shaped('401 Incorrect API key provided: sk-abc…xyz.', { status: 401, lc_error_code: 'MODEL_AUTHENTICATION' }),
        refused(401),
      ],
      ['403', shaped('403 Country, region, or territory not supported', { status: 403 }), refused(403)],
      [
        '404, a model that does not exist',
        shaped('404 The model `gpt-nope` does not exist.', { status: 404, lc_error_code: 'MODEL_NOT_FOUND' }),
        refused(404),
      ],
      ['422', shaped('422 Unprocessable entity', { status: 422 }), refused(422)],
      ['413, another 4xx', shaped('413 Request too large', { status: 413 }), refused(413)],
      ['400 as `response.status`', shaped('Bad Request', { response: { status: 400 } }), refused(400)],
      ['400 as `statusCode`', shaped('Bad Request', { statusCode: 400 }), refused(400)],
      ['400 as AWS SDK v3 puts it (`$metadata.httpStatusCode`)', aws('ValidationException', 400), refused(400)],
      ['403 as AWS SDK v3 puts it', aws('AccessDeniedException', 403), refused(403)],
      [
        '400 on the cause of the error the model throws',
        new Error('the request failed', { cause: shaped('400 Bad Request', { status: 400 }) }),
        refused(400),
      ],
      [
        "400 for a context window too small (LangChain's ContextOverflowError, the status on its cause)",
        ContextOverflowError.fromError(
          shaped("400 This model's maximum context length is 8192 tokens.", { status: 400 }),
        ),
        "the model request does not fit the model's context window",
      ],
    ])(
      '[T-24] %s: the turn ends with a TerminalError that says the model request was refused, and with which status, nothing of the provider’s message, which is on the model request’s span; after one request; the thread holds the message with no reply, and the next turn’s request holds both',
      async (_what, error, message) => {
        const { failed, requests, thread, next, humans, spans } = await turns(error);
        expect(failed).toBeInstanceOf(restate.TerminalError);
        expect(failed.message).toBe(message);
        expect(spans.find((span) => span.name === 'model teller/teller')?.failure).toBe((error as Error).message);
        expect(requests).toBe(1);
        expect(thread).toEqual(['human: Hello']);
        expect(next).toMatch(/^Ask me/);
        expect(humans).toEqual(['Hello', 'Hello again']);
      },
    );

    it('[T-24][T-40] the provider’s message is on the model request’s span, bounded to 1000 characters, and not in the TerminalError', async () => {
      const long = `400 ${'x'.repeat(5000)}`;
      const { failed, spans } = await turns(shaped(long, { status: 400 }));
      expect(failed).toBeInstanceOf(restate.TerminalError);
      expect(failed.message).toBe('the model request was refused (400)');
      expect(spans.find((span) => span.name === 'model teller/teller')?.failure).toBe(`${long.slice(0, 1000)}…`);
    });

    it.each([
      ['408', shaped('408 Request timed out', { status: 408 })],
      ['409', shaped('409 Conflict', { status: 409 })],
      ['425', shaped('425 Too early', { status: 425 })],
      ['429', shaped('429 Rate limit reached for requests', { status: 429, lc_error_code: 'MODEL_RATE_LIMIT' })],
      [
        '429 for a quota used up',
        shaped('429 You exceeded your current quota.', { status: 429, code: 'insufficient_quota' }),
      ],
      ['500', shaped('500 The server had an error', { status: 500 })],
      ['503', shaped('503 The engine is currently overloaded.', { status: 503 })],
      ['a connection error (no status)', shaped('Connection error.', {})],
      ['a timeout (no status)', shaped('Request timed out.', { name: 'TimeoutError' })],
      ['a status only in its message', new Error('the scripted model rejects this request (400 Bad Request)')],
      ['429 as AWS SDK v3 puts it', aws('ThrottlingException', 429)],
      ['500 as AWS SDK v3 puts it', aws('InternalServerException', 500)],
    ])('[T-24] %s: stays retryable, and the retry asks again and answers', async (_what, error) => {
      const model = new Refused(error);
      const object = objectOf(bank, async () => 'moved 5');
      const chat = (ctx: restate.SessionContext) => tellerOf(model)(ctx, ({ ask }) => ask('Hello'));
      const failed = await object.run('inv1', chat).result.catch((e: unknown) => e);
      expect(failed).toBe(error);
      expect(failed).not.toBeInstanceOf(restate.TerminalError);
      expect(await object.run('inv1', chat).result).toMatch(/^Ask me/);
      expect(model.requests).toHaveLength(2);
    });

    // Tested directly on `errors.ts`: LangGraph adds a property to a thrown error, so a frozen one fails inside LangGraph.
    it('[T-24] a frozen error carrying a 400: terminal when marked (also through a cause chain), retryable when unmarked', () => {
      const unmarked = Object.freeze(shaped('400 Frozen unmarked', { status: 400 }));
      expect(terminalOf(unmarked)).toBeUndefined();

      const marked = Object.freeze(shaped('400 Frozen marked', { status: 400 }));
      markModelRequestError(marked);
      expect(terminalOf(marked)).toBeInstanceOf(restate.TerminalError);
      expect(terminalOf(marked)?.message).toBe(refused(400));
      expect(terminalOf(new Error('wrapped', { cause: marked }))?.message).toBe(refused(400));

      expect(() => markModelRequestError('not an object')).not.toThrow();
      expect(() => markModelRequestError(undefined)).not.toThrow();
      expect(terminalOf('not an object')).toBeUndefined();
      expect(terminalOf(undefined)).toBeUndefined();
    });
  });

  it('[T-4][T-19] builds nothing until used, and refuses to be used after its closure ended', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let builds = 0;
    const teller = withLangGraph({
      app: (ctx, checkpointer) => {
        builds++;
        return graphOf(ctx, new Teller({})).compile({ checkpointer });
      },
    });
    let leaked: LangGraph<ReturnType<ReturnType<typeof graphOf>['compile']>> | undefined;
    await object.run('inv1', (ctx) => teller(ctx, async (given) => void (leaked = given))).result;
    expect(builds).toBe(0);
    await expect(leaked!.ask('Hello')).rejects.toThrow(/this invocation has ended/);
    await expect(leaked!.messages()).rejects.toThrow(/this invocation has ended/);
    expect(() => leaked!.app).toThrow(/this invocation has ended/);
    expect(() => leaked!.config).toThrow(/this invocation has ended/);
    // A plain Error, which Restate retries: not a TerminalError.
    const errors = [
      await leaked!.ask('Hello').catch((e: unknown) => e),
      await leaked!.messages().catch((e: unknown) => e),
      (() => {
        try {
          return leaked!.app;
        } catch (e) {
          return e;
        }
      })(),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(restate.TerminalError);
    }
    expect(builds).toBe(0);
  });

  it('[T-19] uses an app compiled with another SqlCheckpointSaver on ctx.db as it is: the thread is the same', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const model = new CountingTeller({});
    const teller = withLangGraph({
      app: (ctx) => graphOf(ctx, model).compile({ checkpointer: new SqlCheckpointSaver(ctx.db) }),
    });
    expect(await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    expect(await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    expect(model.asked).toEqual(['Hello']);
  });

  it("[T-19] uses an app compiled without a checkpointer as it is: LangGraph's own error, retryable, before a model request", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const model = new CountingTeller({});
    const teller = withLangGraph({ app: (ctx) => graphOf(ctx, model).compile() });
    const error = (await object
      .run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello')))
      .result.catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(restate.TerminalError);
    expect(error.message).toMatch(/No checkpointer set/);
    expect(model.asked).toEqual([]);
  });

  it('[T-6][T-7][T-25] reads no messages on a key never written, in a handler and in a view', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const teller = tellerOf(new Teller({}));
    expect(await object.read(historyOf(teller))).toEqual([]);
    expect(await object.run('read', historyOf(teller)).result).toEqual([]);
  });

  it("[T-6][T-25] reads the thread's messages, and writes, asks and calls nothing, a run another invocation left included", async () => {
    const model = new CountingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [2]);
    const teller = tellerOf(model);
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    // inv2 dies in its tool's call and is never retried: its run is left, with a task to run.
    const left = object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(2);
    left.kill();
    const said = [
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
    ];
    let writes = 0;
    expect(await object.run('read', historyOf(teller), { onSync: async () => void writes++ }).result).toEqual(said);
    expect(await object.read(historyOf(teller))).toEqual(said);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toBe(0);
    expect(model.asked).toEqual(['Hello', 'Please move 5 from 1 to 2']);
    expect(calls).toHaveLength(1);
  });

  it('[T-7][T-20][T-21] gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    const seen = await object.read((ctx, open) =>
      teller(ctx, async ({ app, config, ...rest }) => {
        const state = await app.getState(config);
        return {
          config,
          // The view's own attempt: its scopes.
          open: open(),
          values: state.values.messages.length,
          keys: Object.keys(rest),
        };
      }),
    );
    expect(seen.config).toEqual({ configurable: { thread_id: 'main' } });
    expect(seen.open).toBe(0);
    expect(seen.values).toBe(2);
    expect(seen.keys).toEqual(['messages']);
    expect(model.asked).toEqual(['Hello']);
  });

  it('[C-6][C-10][T-26] answers the tool calls a cancelled turn left open, ahead of the next message', async () => {
    const model = new RecordingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const first = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    const request = model.requests.at(-1)!;
    expect(request.map((m) => m.type)).toEqual(['human', 'ai', 'tool', 'human']);
    expect(request[2]).toMatchObject({ answers: request[1]!.calls[0], status: 'error' });
    expect(request[2]!.text).toMatch(/cancelled/);
    expect(unanswered(request)).toEqual([]);
  });

  it('[T-26] answers every open tool call of the thread, not only those of its last message', async () => {
    const model = new RecordingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    // inv1 dies in its tool call and is never retried.
    const left = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    left.kill();
    // The author's own invoke, after it: the open call is no longer in the last message.
    await object.run('inv2', (ctx) =>
      teller(ctx, ({ app, config }) =>
        app.invoke({ messages: [new HumanMessage({ id: ctx.request.id, content: 'Hello' })] }, config),
      ),
    ).result;
    await object.run('inv3', (ctx) => teller(ctx, ({ ask }) => ask('Hello again'))).result;
    const request = model.requests.at(-1)!;
    expect(request.map((m) => m.type)).toEqual(['human', 'ai', 'human', 'ai', 'tool', 'human']);
    expect(request[4]).toMatchObject({ answers: request[1]!.calls[0], status: 'error' });
    expect(unanswered(request)).toEqual([]);
  });

  it("[T-26][A-49] a model that reuses a cut-off call's id in the next turn: LangGraph's ToolNode does not run the call, which the error answer already answers", async () => {
    /** A teller whose tool calls all have the one id `call_same`, as no provider's would. */
    class SameIds extends CountingTeller {
      override reply(messages: BaseMessage[]) {
        const reply = super.reply(messages);
        for (const call of reply.tool_calls ?? []) call.id = 'call_same';
        return reply;
      }
    }
    const model = new SameIds({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const left = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    left.kill();
    const answer = await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Please move 7 from 1 to 2'))).result;
    // The second call has the id the error answer of T-26 answers: not run, and the model is asked again at once.
    expect(calls).toHaveLength(1);
    expect(answer).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'Please move 7 from 1 to 2', 'On it.']);
  });

  it('[T-26] adds no message ahead of the next one when no tool call is open', async () => {
    const model = new RecordingTeller({});
    const { object } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    expect(model.requests.at(-1)!.map((m) => m.type)).toEqual(['human', 'ai', 'tool', 'ai', 'human']);
  });

  it('[T-21][T-26] resumes a retry of the same request, its tool call open, without answering the call itself', async () => {
    const model = new RecordingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const chat = (ctx: restate.SessionContext) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    const request = model.requests.at(-1)!;
    expect(request.map((m) => m.type)).toEqual(['human', 'ai', 'tool']);
    expect(request[2]).toMatchObject({ text: 'moved 5', status: 'success' });
  });

  it('[T-9] runs in the thread the options name', async () => {
    const model = new CountingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const other = withLangGraph({
      app: (ctx, checkpointer) => graphOf(ctx, model).compile({ checkpointer }),
      thread: 'other',
    });
    await object.run('inv1', (ctx) => other(ctx, ({ ask }) => ask('Hello'))).result;
    expect(await object.read(historyOf(tellerOf(model)))).toEqual([]);
    expect(await object.read(historyOf(other))).toHaveLength(2);
  });
});

/** A tool `name` that works `ms`, then opens a span `inner <name>` of its own, counting how many are at work at once. */
const working = (ctx: restate.SessionContext, name: string, ms: number, atWork: { now: number; most: number }) =>
  tool(
    async () => {
      atWork.most = Math.max(atWork.most, ++atWork.now);
      await new Promise((resolve) => setTimeout(resolve, ms));
      await ctx.span(`inner ${name}`, async () => undefined);
      atWork.now--;
      return `${name} done`;
    },
    { name, description: 'Works a while.', schema: z.object({}) },
  );

/** A teller that calls the tools `first` and `second` in one reply, then answers with their results. */
class BothTeller extends Teller {
  override reply(messages: BaseMessage[]) {
    if (messages.at(-1)!.getType() === 'human') {
      return new AIMessage({
        content: '',
        tool_calls: [
          { id: 'call_first', name: 'first', args: {} },
          { id: 'call_second', name: 'second', args: {} },
        ],
      });
    }
    return new AIMessage(
      `Done: ${messages
        .filter((m) => m.getType() === 'tool')
        .map((m) => m.text)
        .join(', ')}`,
    );
  }
}

/** A graph of `model` and `tools`, until the model answers. */
const toolGraph =
  (model: Teller, tools: ConstructorParameters<typeof ToolNode>[0]) => (checkpointer: SqlCheckpointSaver) =>
    new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });

/** A tool turn of the teller, with its spans recorded in `spans` if given: what it asked, called, kept and committed. */
async function tellerTurn(spans?: Span[]) {
  const model = new CountingTeller({});
  const { object, calls, keptInTool } = bankDyingIn(bank, []);
  model.open = () => object.open();
  let commits = 0;
  const answer = await object.run(
    'inv1',
    (ctx) => tellerOf(model)(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')),
    { spans, onSync: async () => void commits++ },
  ).result;
  return {
    answer,
    asked: model.asked,
    kept: model.kept,
    keptInTool,
    calls: calls.map(([n, c]) => [n, c.idempotencyKey]),
    commits,
  };
}

describe('withLangGraph: spans', () => {
  it("[T-40] makes each model request a span `model <provider>/<model name>`, each tool call `tool <name>` and each node's run `node <name>`, in the order LangGraph runs them", async () => {
    const model = new CountingTeller({});
    const { object, calls } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run(
      'inv1',
      (ctx) => tellerOf(model)(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')),
      {
        spans,
      },
    ).result;
    expect(answer).toBe('Done: moved 5');
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model teller/teller' },
      { name: 'node tools' },
      { name: 'tool transfer' },
      { name: 'node model' },
      { name: 'model teller/teller' },
    ]);
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);
  });

  it('[T-40] the turn is the same with the spans: the same model requests, calls, scopes and commits', async () => {
    const spans: Span[] = [];
    const shown = await tellerTurn(spans);
    expect(spans).toHaveLength(6);
    expect(shown).toEqual(await tellerTurn());
  });

  it('[T-40] puts the spans under the span the closure runs in; what a tool opens is beside its span, not under it', async () => {
    const model = new BothTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const atWork = { now: 0, most: 0 };
    const teller = withLangGraph({
      app: (ctx, checkpointer) =>
        toolGraph(model, [working(ctx, 'first', 50, atWork), working(ctx, 'second', 50, atWork)])(checkpointer),
    });
    const spans: Span[] = [];
    const answer = await object.run(
      'inv1',
      (ctx) => ctx.span('outer', () => teller(ctx, ({ ask }) => ask('Do both'))),
      {
        spans,
      },
    ).result;
    expect(answer).toBe('Done: first done, second done');
    // The two tool calls of one reply were at work at once: a span each.
    expect(atWork.most).toBe(2);
    expect(spans).toEqual([
      { name: 'outer' },
      { name: 'node model', parent: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
      { name: 'node tools', parent: 'outer' },
      { name: 'tool first', parent: 'outer' },
      { name: 'tool second', parent: 'outer' },
      { name: 'inner first', parent: 'outer' },
      { name: 'inner second', parent: 'outer' },
      { name: 'node model', parent: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
    ]);
  });

  it("[T-40] a tool that throws: its span ends with the tool's error, and the model gets ToolNode's error message as without spans", async () => {
    const model = new CountingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const broken = tool(
      async () => {
        throw new Error('the tool broke');
      },
      {
        name: 'transfer',
        description: 'Move money.',
        schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
      },
    );
    const teller = withLangGraph({ app: (_ctx, checkpointer) => toolGraph(model, [broken])(checkpointer) });
    const spans: Span[] = [];
    const answer = await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')), {
      spans,
    }).result;
    expect(answer).toMatch(/^Done: Error: the tool broke/);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model teller/teller' },
      { name: 'node tools' },
      { name: 'tool transfer', failure: 'the tool broke' },
      { name: 'node model' },
      { name: 'model teller/teller' },
    ]);
  });

  it("[T-40] a model request that fails: its span and its node's end with the error, the model's bounded to 1000 characters", async () => {
    const long = `500 ${'y'.repeat(5000)}`;
    class Failing extends Teller {
      override async _generate(): Promise<ChatResult> {
        throw new Error(long);
      }
    }
    const object = objectOf(bank, async () => 'moved 5');
    const spans: Span[] = [];
    const error = (await object
      .run('inv1', (ctx) => tellerOf(new Failing({}))(ctx, ({ ask }) => ask('Hello')), { spans })
      .result.catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(long);
    expect(error).not.toBeInstanceOf(restate.TerminalError);
    expect(spans.map((s) => s.name)).toEqual(['node model', 'model teller/teller']);
    expect(spans[1]!.failure).toBe(`${long.slice(0, 1000)}…`);
    expect(spans[0]!.failure).toBe(`${long.slice(0, 1000)}…`);
  });

  it.each([
    ['rejects with the signal’s reason', () => new WaitingTeller({})],
    ['ignores the signal and never settles', () => new HangingTeller({})],
  ])(
    "[T-40][C-2] a model request a cancellation stops, whose request %s: its span and its node's end as aborted",
    async (_how, make) => {
      const model = make();
      const object = objectOf(bank, async () => 'moved 5');
      const spans: Span[] = [];
      const run = object.run('inv1', (ctx) => tellerOf(model)(ctx, ({ ask }) => ask('Hello')), { spans });
      await model.started.promise;
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      expect(spans).toEqual([
        { name: 'node model', failure: 'aborted' },
        { name: 'model teller/teller', failure: 'aborted' },
      ]);
    },
  );

  it.each([
    ['rejects with the signal’s reason', true],
    ['ignores the signal', false],
  ])(
    "[T-40][C-5] a tool call a cancellation stops, whose tool %s: its span and its node's end as aborted; the steps before end as they did",
    async (_how, honours) => {
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const audit = tool(
        async (_args, config) => {
          started.resolve();
          if (!honours) await finish.promise;
          else {
            await new Promise((_resolve, reject) =>
              config.signal!.addEventListener('abort', () => reject(config.signal!.reason as Error), { once: true }),
            );
          }
          return 'audited';
        },
        { name: 'audit', description: 'Audits.', schema: z.object({}) },
      );
      const teller = withLangGraph({ app: (_ctx, checkpointer) => toolGraph(new Teller({}), [audit])(checkpointer) });
      const object = objectOf(bank, async () => 'moved 5');
      const spans: Span[] = [];
      const run = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please audit')), { spans });
      await started.promise;
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      finish.resolve();
      expect(spans).toEqual([
        { name: 'node model' },
        { name: 'model teller/teller' },
        { name: 'node tools', failure: 'aborted' },
        { name: 'tool audit', failure: 'aborted' },
      ]);
    },
  );

  it('[T-40][C-11] a node a cancellation stops while no model request or tool call is open (its own database call takes the owed cancellation): its span ends as aborted', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const teller = withLangGraph({
      app: (ctx, checkpointer) =>
        new StateGraph(MessagesAnnotation)
          .addNode('step', async () => {
            started.resolve();
            await gate.promise;
            await ctx.db.values('SELECT 1');
            return { messages: [] };
          })
          .addEdge(START, 'step')
          .compile({ checkpointer }),
    });
    const object = objectOf(bank, async () => 'moved 5');
    const spans: Span[] = [];
    const run = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello')), { spans });
    await started.promise;
    expect(object.open()).toBe(0);
    run.cancel();
    gate.resolve();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([{ name: 'node step', failure: 'aborted' }]);
  });

  it('[T-40] a model request that rejects with undefined: its span and its node’s end failed, not as succeeded', async () => {
    class Undefined extends Teller {
      override _generate(): Promise<ChatResult> {
        // oxlint-disable-next-line prefer-promise-reject-errors
        return Promise.reject(undefined);
      }
    }
    const object = objectOf(bank, async () => 'moved 5');
    const spans: Span[] = [];
    await object
      .run('inv1', (ctx) => tellerOf(new Undefined({}))(ctx, ({ ask }) => ask('Hello')), { spans })
      .result.catch(() => undefined);
    expect(spans).toEqual([
      { name: 'node model', failure: 'undefined' },
      { name: 'model teller/teller', failure: 'undefined' },
    ]);
  });

  it('[T-40] names a model that gives no model name by its provider alone', async () => {
    class Unnamed extends Teller {
      override getLsParams(options: this['ParsedCallOptions']) {
        return { ...super.getLsParams(options), ls_model_name: undefined };
      }
    }
    const object = objectOf(bank, async () => 'moved 5');
    const spans: Span[] = [];
    await object.run('inv1', (ctx) => tellerOf(new Unnamed({}))(ctx, ({ ask }) => ask('Hello')), { spans }).result;
    expect(spans.map((s) => s.name)).toEqual(['node model', 'model teller']);
  });
});

describe('withLangGraph, with a prebuilt agent (createReactAgent)', () => {
  it('[T-22][T-23][U-7] keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps', async () => {
    const model = new CountingTeller({});
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    model.open = () => object.open();
    const agent = agentOf(model);
    const chat = (ctx: restate.SessionContext) => agent(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Please move 5 from 1 to 2']);

    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    // Not asked again for the stored reply that called the tool: only for the tool's result.
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    // The tool ran again under the same tool call id: the same idempotency key.
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(model.kept).toEqual([1, 1]);
    expect(keptInTool).toEqual([1, 1]);
    expect(object.open()).toBe(0);
  });

  it("[C-2][A-23] stops the model request on a cancellation through the config's signal", async () => {
    const model = new WaitingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const run = object.run('inv1', (ctx) => agentOf(model)(ctx, ({ ask }) => ask('Hello')));
    await model.started.promise;
    expect(object.open()).toBe(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(model.aborted).toBeInstanceOf(restate.CancelledError);
    expect(object.open()).toBe(0);
  });
});

describe('LangGraph on a plain session object, through its integration', () => {
  it('resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it', async () => {
    const model = new CountingTeller({});
    // The first attempt dies in the tool's call: it never returns.
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    model.open = () => object.open();
    const first = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', model));
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Please move 5 from 1 to 2']);

    const second = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', model));
    expect(await second.result).toBe('Done: moved 5');
    // Asked once for the prompt, and once for the tool's result: not again for the stored reply.
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(calls[0]![1].idempotencyKey).toMatch(/^inv1:call_/);
    // Each model request ran kept alive (`KeepRunAlive`), and so did the tool, its call on Restate included.
    expect(model.kept).toEqual([1, 1]);
    expect(keptInTool).toEqual([1, 1]);

    // A retry after the answer answers again from the thread, without the model.
    expect(await object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', model)).result).toBe(
      'Done: moved 5',
    );
    expect(model.asked).toHaveLength(2);

    const third = object.run('inv2', (ctx) => turn(ctx, 'Hello', model));
    expect(await third.result).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(await object.read(history)).toEqual([
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: moved 5',
      'ai: Done: moved 5',
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('reads an empty history in a view on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    expect(await object.read(history)).toEqual([]);
  });
});
