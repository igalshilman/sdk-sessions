// pi-durable natively on a plain session object, with only the integration's
// entry (@restatedev/agents/pi): a turn whose attempt dies in a tool
// call is finished by the next attempt of the same invocation, without asking
// the model again for what pi stored, and the tool's call to another object
// carries the same idempotency key both times. A second message continues
// pi's history; a view reads it back. `withPi` hands each invocation a fresh
// registry, `ask`, reads that resume nothing, and a Harness kept alive,
// that aborts a left run, opened on first use and closed at the closure's end.
import { describe, expect, it, type MockInstance, vi } from 'vitest';
import * as restate from '@restatedev/sessions';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { obj, int } from '@earendil-works/pi-schema';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type Registry,
  ROOT_CONVERSATION_ID,
} from '@earendil-works/pi-durable';
import { keptModels, keptTools, openSqlKvStorage, type PiOptions, withPi } from '@restatedev/agents/pi';
import { callTools, fakeProvider, say, teller, textOf, unavailable } from './fakes/pi.ts';
import { bankDyingIn, objectOf, type Span } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'pi_bank', handlers: {} });

/** The teller, counting the model's requests, and the attempt's open `ctx.working` scopes (`open`) at each. */
function tellerModels(open: () => number = () => 0) {
  const asked: string[] = [];
  const kept: number[] = [];
  /** The messages the model saw, at each request. */
  const seen: number[] = [];
  const models = createModels();
  models.setProvider(
    fakeProvider('teller', 'teller', (context) => {
      asked.push(textOf(context.messages.at(-1)!.content));
      seen.push(context.messages.length);
      kept.push(open());
      return teller(context);
    }),
  );
  return { models, asked, seen, kept };
}

/** The bank's `transfer`, which calls `books` with an idempotency key of the request and the call. */
const transferOf = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move money.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay: 'safe',
    execute: async (args, { callId }) => {
      const moved = await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` }).transfer(args);
      return { output: [{ type: 'text', text: moved }] };
    },
  });

/** The bank's extension: `transfer`. */
const bankOf = (ctx: restate.SessionContext) => defineExtension({ name: 'bank', tools: [transferOf(ctx)] });

/** An `audit` tool, which notes the request it ran in, in `audits`. */
const auditOf = (ctx: restate.SessionContext, audits: string[]) =>
  defineTool({
    name: 'audit',
    description: 'Audit the books.',
    parameters: obj({}),
    replay: 'safe',
    execute: async () => {
      audits.push(ctx.request.id);
      return { output: [{ type: 'text', text: 'audited' }] };
    },
  });

/** The bank's tools in a registry. */
function registryOf(ctx: restate.SessionContext) {
  const registry = createRegistry();
  registry.install(bankOf(ctx));
  return registry;
}

/** Submits `message` under the request id, waits for its run, and returns the answer. */
async function answerIn(ctx: restate.SessionContext, harness: Harness, message: string) {
  const context = BACKGROUND_CONTEXT;
  const root = await harness.root(context, { agent: { model: { provider: 'teller', modelId: 'teller' } } });
  const submission = await root.submit({ type: 'input', content: message, requestId: ctx.request.id }, context);
  const { status, reason } = await submission.wait(context);
  if (status !== 'done') throw new restate.TerminalError(`unanswered: ${reason ?? status}`);
  const { messages } = await root.context(context);
  return textOf(messages.at(-1)!.content);
}

/** A turn of pi for `message`, once per invocation, wired with the pieces. */
async function turn(ctx: restate.SessionContext, message: string, models: ReturnType<typeof createModels>) {
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(
    await openSqlKvStorage(ctx.db),
    {
      models: keptModels(ctx, models),
      registry: keptTools(ctx, registryOf(ctx)),
      settings: { restartLimit: Infinity },
    },
    context,
  );
  try {
    return await answerIn(ctx, harness, message);
  } finally {
    await harness.close(context);
  }
}

/** `read` on a read-only Harness over `db`, opened with the pieces. */
async function readOnly<T>(db: restate.Database, read: (harness: Harness) => Promise<T>) {
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(
    await openSqlKvStorage(db),
    { models: createModels(), registry: createRegistry(), readOnly: true },
    context,
  );
  try {
    return await read(harness);
  } finally {
    await harness.close(context);
  }
}

/** pi's history, read through a read-only Harness over `db`. */
const historyIn = (db: restate.Database) =>
  readOnly(db, async (harness) => {
    const context = BACKGROUND_CONTEXT;
    // The root conversation, if a turn made it: `harness.root` would make it, which a read-only Harness refuses.
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    if (!root) return [];
    const { messages } = await root.context(context);
    // The model's context: pi's system prompt first, then the conversation.
    return messages.flatMap((m) => (m.role === 'system' ? [] : [`${m.role}: ${textOf(m.content)}`]));
  });

/** pi's history, read in a view: a view's database reads only, and `openSqlKvStorage` takes a handler's. */
const history = (ctx: restate.ViewContext) => historyIn(ctx.db as restate.Database);

describe('pi on a plain session object, through its integration', () => {
  it('[T-8][T-12][A-16][U-7] finishes a turn its attempt died in, without asking the model again, and continues it', async () => {
    const { models, asked, seen, kept } = tellerModels(() => object.open());
    // The first attempt dies in the tool's call: it never returns.
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    const first = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', models));
    await inTool(1);
    first.kill();
    expect(asked).toEqual(['Please move 5 from 1 to 2']);

    const second = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', models));
    expect(await second.result).toBe('Done: moved 5');
    // Asked once for the prompt, and once for the tool's result: not again for the stored tool call.
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    // The tool ran again with the same call id: the same idempotency key.
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(calls[0]![1].idempotencyKey).toMatch(/^inv1:/);

    const third = object.run('inv2', (ctx) => turn(ctx, 'Hello', models));
    expect(await third.result).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    // pi's own history carried the first turn into the next invocation's request: after pi's system prompt, each
    // request saw the one before it and two messages more (a reply and what answered it).
    expect(seen).toEqual([2, 4, 6]);
    // Each model request ran kept alive (`keptModels`), and so did the tool, its call on Restate included (`keptTools`).
    expect(kept).toEqual([1, 1, 1]);
    expect(keptInTool).toEqual([1, 1]);
  });

  // Finding: pi-durable's storage cannot open on a view's database. `SqliteStorage.open` applies its migrations
  // in a transaction (CREATE TABLE IF NOT EXISTS, INSERT OR IGNORE) before anything else, also for a read-only
  // Harness, and a view's `ctx.db` has no `transaction` or `execute` (a frozen reader of query, get and values).
  it.fails('reads the history through pi in a view', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello', models)).result;
    expect(await object.read(history)).toEqual([
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('[T-7] cannot open pi-durable storage on a view: its open writes', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello', models)).result;
    await expect(object.read(history)).rejects.toThrow(/transaction is not a function/);
  });

  it('reads the history through pi in a handler, as the example does', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello', models)).result;
    expect(await object.run('read', (ctx) => historyIn(ctx.db)).result).toEqual([
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('reads an empty history in a handler on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    expect(await object.run('read', (ctx) => historyIn(ctx.db)).result).toEqual([]);
  });
});

/** The request ids of the Harness's live inputs. */
const live = (h: Harness) =>
  h
    .inspect(BACKGROUND_CONTEXT)
    .then(({ submissions }) => submissions.flatMap((s) => (s.type === 'input' ? [s.requestId] : [])));

/** Harness.open, spied: each Harness it opens, with its options and its spied `close`. */
function spyOpen() {
  const real = Harness.open.bind(Harness);
  const opened: { options: Parameters<typeof Harness.open>[1]; close: MockInstance }[] = [];
  const spy = vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    const harness = await real(storage, options, context);
    opened.push({ options, close: vi.spyOn(harness, 'close') });
    return harness;
  });
  return { opened, [Symbol.dispose]: () => spy.mockRestore() };
}

/** `harness`'s close, spied: it closes the Harness, then fails. */
function failingClose(harness: Harness) {
  const real = harness.close.bind(harness);
  return vi.spyOn(harness, 'close').mockImplementation(async (context) => {
    await real(context);
    throw new Error('the close failed');
  });
}

/** A turn of `pi`: the bank's tools installed at the top of the closure, then `ask`. */
const chatOn = (pi: ReturnType<typeof withPi>) => (ctx: restate.SessionContext, message: string) =>
  pi(ctx, ({ ask, registry }) => {
    registry.install(bankOf(ctx));
    return ask(message);
  });

/** The root conversation's messages, read through `pi`, as `role: text` without pi's system prompt. */
const historyOn = (pi: ReturnType<typeof withPi>) => (ctx: restate.SessionContext) =>
  pi(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) => (m.role === 'system' ? [] : [`${m.role}: ${textOf(m.content)}`])),
  );

/** An `audit` tool that opens a span `ledger` of its own. */
const ledger = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'audit',
    description: 'Audit the books.',
    parameters: obj({}),
    execute: async () => {
      await ctx.span('ledger', async () => undefined);
      return { output: [{ type: 'text', text: 'audited' }] };
    },
  });

/** A tool `name` whose `execute` throws `error`. */
const throwing = (name: string, error: Error) =>
  defineTool({
    name,
    description: 'Throws.',
    parameters: obj({}),
    execute: async () => {
      throw error;
    },
  });

describe('withPi', () => {
  const model = { provider: 'teller', modelId: 'teller' };

  it.each([
    ['as they are', (models: ReturnType<typeof createModels>) => models, undefined],
    ['as functions', (models: ReturnType<typeof createModels>) => () => models, () => undefined],
  ] as const)(
    "[T-10][U-7] keeps harness()'s model requests and tool calls alive, with models and settings given %s",
    async (_how, given, settings) => {
      const { models, asked, kept } = tellerModels(() => object.open());
      const { object, calls, keptInTool } = bankDyingIn(bank, []);
      const pi = withPi({ models: given(models), settings });
      const answer = await object.run('inv1', (ctx) =>
        pi(ctx, async ({ harness, registry }) => {
          registry.install(bankOf(ctx));
          return answerIn(ctx, await harness(), 'Please move 5 from 1 to 2');
        }),
      ).result;
      expect(answer).toBe('Done: moved 5');
      expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
      expect(kept).toEqual([1, 1]);
      expect(calls).toHaveLength(1);
      expect(keptInTool).toEqual([1]);
      expect(object.open()).toBe(0);
    },
  );

  it('[T-17][U-7] answers a tool turn, its tool installed in the closure, kept alive', async () => {
    const { models, asked, kept } = tellerModels(() => object.open());
    const { object, calls, keptInTool } = bankDyingIn(bank, []);
    const chat = chatOn(withPi({ models, agent: { model } }));
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(kept).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    expect(keptInTool).toEqual([1]);
  });

  it('[T-1] hands each invocation its own registry: a tool installed in one is not in the next', async () => {
    // A model that calls `transfer` for any message, and reports its result.
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) =>
        context.messages.at(-1)!.role === 'toolResult'
          ? say(`Done: ${textOf(context.messages.at(-1)!.content)}`)
          : callTools([['transfer', { from: 1, to: 2, amount: 5 }]]),
      ),
    );
    const { object, calls } = bankDyingIn(bank, []);
    const pi = withPi({ models, agent: { model } });
    const registries: Registry[] = [];
    const chat = (ctx: restate.SessionContext, install: boolean) =>
      pi(ctx, ({ ask, registry }) => {
        registries.push(registry);
        if (install) registry.install(bankOf(ctx));
        return ask('Please move 5 from 1 to 2');
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, true)).result).toBe('Done: moved 5');
    // The model calls `transfer` again, which this invocation does not have: pi answers it as not available.
    expect(await object.run('inv2', (ctx) => chat(ctx, false)).result).toMatch(
      /^Done: .*Tool transfer is not available/s,
    );
    expect(calls).toHaveLength(1);
    expect(registries[1]).not.toBe(registries[0]);
    expect(registries[1]!.snapshot().tools()).toEqual([]);
  });

  it('[T-17][U-7] answers a tool turn, its tool given by the `tools` option, kept alive', async () => {
    const { models, asked, kept } = tellerModels(() => object.open());
    const { object, calls, keptInTool } = bankDyingIn(bank, []);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const answer = await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    expect(answer).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(kept).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    expect(keptInTool).toEqual([1]);
  });

  it("[T-1] calls the `tools` option once per invocation, with its ctx: each turn's tool is bound to its own", async () => {
    const { models } = tellerModels();
    const { object, calls } = bankDyingIn(bank, []);
    const tools = vi.fn<NonNullable<PiOptions['tools']>>((ctx) => [transferOf(ctx)]);
    const pi = withPi({ models, agent: { model }, tools });
    const seen: restate.SessionContext[] = [];
    const chat = (ctx: restate.SessionContext) =>
      pi(ctx, ({ ask, registry }) => {
        seen.push(ctx);
        // The option's tools are in the closure's registry already.
        expect(
          registry
            .snapshot()
            .tools()
            .map(({ tool }) => tool.name),
        ).toEqual(['transfer']);
        return ask('Please move 5 from 1 to 2');
      });
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    expect(await object.run('inv2', chat).result).toBe('Done: moved 5');
    expect(tools).toHaveBeenCalledTimes(2);
    expect(tools.mock.calls[0]![0]).toBe(seen[0]);
    expect(tools.mock.calls[1]![0]).toBe(seen[1]);
    expect(calls.map(([, call]) => call.idempotencyKey)).toEqual([
      expect.stringMatching(/^inv1:/),
      expect.stringMatching(/^inv2:/),
    ]);
  });

  it.each([
    ['names it gets its tools', ['withPi.tools', 'audit'], /^Done: moved 5$/, 1],
    ['leaves it out does not', ['audit'], /^Done: .*Tool transfer is not available/s, 0],
  ] as const)(
    "[T-9][T-17][A-32] installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s",
    async (_how, names, answered, transfers) => {
      const { models } = tellerModels();
      const { object, calls } = bankDyingIn(bank, []);
      // Selected by name, as pi stores a selection: `audit` is installed in the closure.
      const extensions = names.map((name) => defineExtension({ name }));
      const pi = withPi({ models, agent: { model, extensions }, tools: (ctx) => [transferOf(ctx)] });
      const answer = await object.run('inv1', (ctx) =>
        pi(ctx, ({ ask, registry }) => {
          registry.install(defineExtension({ name: 'audit', tools: [auditOf(ctx, [])] }));
          return ask('Please move 5 from 1 to 2');
        }),
      ).result;
      expect(answer).toMatch(answered);
      expect(calls).toHaveLength(transfers);
    },
  );

  it('[T-14][A-16] runs again a tool call of the `tools` option a crash cut off, under the same call id', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-17] takes tools from the `tools` option and the closure together', async () => {
    const { models } = tellerModels();
    const { object, calls } = bankDyingIn(bank, []);
    const audits: string[] = [];
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext, message: string) =>
      pi(ctx, ({ ask, registry }) => {
        registry.install(defineExtension({ name: 'audit', tools: [auditOf(ctx, audits)] }));
        return ask(message);
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Please audit the books')).result).toBe('Done: audited');
    expect(calls).toHaveLength(1);
    expect(audits).toEqual(['inv2']);
  });

  it('[T-2][T-12][A-15] answers a retried attempt of the same request without submitting the message again', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model } });
    const chat = chatOn(pi);
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    const said = await object.run('read', historyOn(pi)).result;
    expect(said.filter((m) => m.startsWith('user: '))).toEqual(['user: Please move 5 from 1 to 2']);
  });

  it("[T-3] answers a second ask under the same request id with the first's answer, and asks nothing", async () => {
    const { models, asked } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [await ask('Hello'), await ask('Please audit the books')]),
    ).result;
    expect(answers).toEqual([
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
    expect(asked).toEqual(['Hello']);
    const said = await object.run('read', historyOn(pi)).result;
    expect(said.filter((m) => m.startsWith('user: '))).toEqual(['user: Hello']);
  });

  it('[T-11] ends a run pi does not end done with a TerminalError', async () => {
    const models = createModels();
    models.setProvider(fakeProvider('teller', 'teller', () => unavailable('503 Service Unavailable')));
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model }, settings: { retry: { enabled: false } } }));
    const run = object.run('inv1', (ctx) => chat(ctx, 'Hello'));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: /);
  });

  it("[T-11] gives pi the root conversation's agent: its model answers", async () => {
    const models = createModels();
    models.setProvider(fakeProvider('teller', 'teller', teller));
    models.setProvider(
      fakeProvider('echo', 'echo', (context) => say(`echo: ${textOf(context.messages.at(-1)!.content)}`)),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model: { provider: 'echo', modelId: 'echo' } } }));
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Hello')).result).toBe('echo: Hello');
  });

  it("[T-10][A-17][U-3] sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again", async () => {
    const { models } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1, 2, 3, 4, 5]);
    const chat = chatOn(withPi({ models, agent: { model } }));
    for (let n = 1; n <= 5; n++) {
      const attempt = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
      await inTool(n);
      attempt.kill();
    }
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(calls).toHaveLength(6);
  });

  it("[T-10][A-17] takes the author's restart limit: a tool call cut off once does not run again under a limit of 1", async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const chat = chatOn(withPi({ models, agent: { model }, settings: { restartLimit: 1 } }));
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toMatch(/^Done: /);
    expect(calls).toHaveLength(1);
    // The model got the cut-off call's error result instead.
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toBe('moved 5');
  });

  it('[T-16][T-18][A-17] aborts a run another invocation left before the work, and a read leaves it', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model } });
    // inv1 dies in its tool's call and is never retried: its run is left.
    const first = object.run('inv1', (ctx) => chatOn(pi)(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    // A read opens one read-only Harness, with the author's models as they are, and leaves the run.
    {
      using spied = spyOpen();
      await object.run('read', (ctx) => pi(ctx, ({ messages }) => messages())).result;
      expect(spied.opened).toHaveLength(1);
      expect(spied.opened[0]!.options.readOnly).toBe(true);
      expect(spied.opened[0]!.options.models).toBe(models);
      expect(spied.opened[0]!.close).toHaveBeenCalledOnce();
    }
    expect(await object.run('look', (ctx) => readOnly(ctx.db, live)).result).toEqual(['inv1']);
    // Before inv2's work, the left run is aborted: its tool is not called again, and its prompt not asked again.
    const second = object.run('inv2', (ctx) =>
      pi(ctx, async ({ harness, registry }) => {
        registry.install(bankOf(ctx));
        const h = await harness();
        expect(await live(h)).toEqual([]);
        return answerIn(ctx, h, 'Hello');
      }),
    );
    expect(await second.result).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(calls).toHaveLength(1);
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'Hello']);
  });

  it('[T-16] a tool call in flight when its invocation ended, never retried, reads as aborted to the next turn, though its call to another object completed', async () => {
    const { models, asked } = tellerModels();
    const landed = Promise.withResolvers<void>();
    const { object, calls } = bankDyingIn(bank, []);
    // `transfer`, whose call completes, after which the tool never returns: the attempt is killed there.
    const settling = (ctx: restate.SessionContext) =>
      defineTool({
        name: 'transfer',
        description: 'Move money.',
        parameters: obj({ from: int(), to: int(), amount: int() }),
        replay: 'safe',
        execute: async (args, { callId }) => {
          await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` }).transfer(args);
          landed.resolve();
          return new Promise<never>(() => {});
        },
      });
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [settling(ctx)] });
    const first = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await landed.promise;
    first.kill();
    // inv1 is never retried (killed in Restate): the next invocation aborts its run.
    expect(await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hello'))).result).toMatch(/^Ask me/);
    expect(calls).toHaveLength(1);
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'Hello']);
    expect(await object.run('read', historyOn(pi)).result).toEqual([
      'user: Please move 5 from 1 to 2',
      'assistant: On it.',
      'toolResult: <harness>\n[error] Tool transfer was aborted\n</harness>',
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('[T-6][T-10] opens nothing until used, then one Harness for writing, read through after an ask, and closes it', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    using spied = spyOpen();
    await object.run('inv0', (ctx) => pi(ctx, async () => 'nothing')).result;
    expect(spied.opened).toHaveLength(0);
    const said = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask, messages }) => {
        await ask('Hello');
        return (await messages()).map((m) => m.role);
      }),
    ).result;
    expect(said).toEqual(['user', 'assistant']);
    expect(spied.opened).toHaveLength(1);
    expect(spied.opened[0]!.options.readOnly).toBeUndefined();
    expect(spied.opened[0]!.close).toHaveBeenCalledOnce();
  });

  it('[T-5] closes the Harness when the work throws', async () => {
    const { models } = tellerModels();
    const { object } = bankDyingIn(bank, []);
    const pi = withPi({ models });
    let close: MockInstance | undefined;
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ harness }) => {
        close = vi.spyOn(await harness(), 'close');
        throw new Error('the work failed');
      }),
    );
    await expect(run.result).rejects.toThrow('the work failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it("[T-5] keeps the work's error when closing the Harness fails too", async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models });
    let close: MockInstance | undefined;
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ harness }) => {
        close = failingClose(await harness());
        throw new restate.TerminalError('the work failed');
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow('the work failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('[T-5] fails the invocation when closing the Harness fails after the work succeeded', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models });
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ harness }) => {
        failingClose(await harness());
        return 'done';
      }),
    );
    await expect(run.result).rejects.toThrow('the close failed');
  });

  it('[T-4] refuses to be used after its closure ended', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    let leaked: Parameters<Parameters<typeof pi>[1]>[0] | undefined;
    await object.run('inv1', (ctx) => pi(ctx, async (given) => void (leaked = given))).result;
    await expect(leaked!.ask('Hello')).rejects.toThrow(/has ended/);
    await expect(leaked!.messages()).rejects.toThrow(/has ended/);
    // A promise that rejects, not a synchronous throw.
    const harness = leaked!.harness();
    await expect(harness).rejects.toThrow(/has ended/);
    // A plain Error, which Restate retries: not a TerminalError.
    for (const late of [leaked!.ask('Hello'), leaked!.messages(), leaked!.harness()]) {
      const error = await late.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(restate.TerminalError);
    }
    // The registry stays writable.
    expect(() => leaked!.registry.install(defineExtension({ name: 'late' }))).not.toThrow();
  });

  it('[T-6][T-18] reads no messages on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models: createModels() });
    expect(await object.run('read', (ctx) => pi(ctx, ({ messages }) => messages())).result).toEqual([]);
  });

  it("[T-6][T-18] reads the turn's messages, and writes, asks and calls nothing, a run another invocation left included", async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [2]);
    const pi = withPi({ models, agent: { model } });
    await object.run('inv1', (ctx) => chatOn(pi)(ctx, 'Hello')).result;
    // inv2 dies in its tool's call and is never retried: its run is left.
    const left = object.run('inv2', (ctx) => chatOn(pi)(ctx, 'Please move 5 from 1 to 2'));
    await inTool(2);
    left.kill();
    let writes = 0;
    const read = object.run('read', historyOn(pi), { onSync: async () => void writes++ });
    expect((await read.result).slice(0, 3)).toEqual([
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'user: Please move 5 from 1 to 2',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toBe(0);
    expect(asked).toEqual(['Hello', 'Please move 5 from 1 to 2']);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['two closures of one factory', (pi: ReturnType<typeof withPi>) => [pi, pi]],
    ['two factories', (pi: ReturnType<typeof withPi>, other: ReturnType<typeof withPi>) => [pi, other]],
  ] as const)(
    "[T-3] answers a second ask under the invocation id across %s with the first's answer, and asks nothing",
    async (_how, pick) => {
      const { models, asked } = tellerModels();
      const object = objectOf(bank, async () => 'moved 5');
      const [a, b] = pick(withPi({ models, agent: { model } }), withPi({ models, agent: { model } }));
      const answers = await object.run('inv1', async (ctx) => [
        await a!(ctx, ({ ask }) => ask('Hello')),
        await b!(ctx, ({ ask }) => ask('Please audit the books')),
      ]).result;
      expect(answers).toEqual([
        'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
        'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      ]);
      expect(asked).toEqual(['Hello']);
    },
  );

  it("[T-3] rejects a second ask under the id of a failed first ask with the first's error, and asks nothing", async () => {
    const models = createModels();
    let requests = 0;
    models.setProvider(
      fakeProvider('teller', 'teller', () => {
        requests++;
        return unavailable('503 Service Unavailable');
      }),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, settings: { retry: { enabled: false } } });
    const errors: unknown[] = [];
    const run = object.run('inv1', async (ctx) => {
      await pi(ctx, ({ ask }) => ask('Hello')).catch((e: unknown) => void errors.push(e));
      return pi(ctx, ({ ask }) => ask('Hello again'));
    });
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: model_error/);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toMatch(/^TerminalError: unanswered: model_error/);
    expect(requests).toBe(1);
  });

  it.each([
    ['the invocation id', undefined, undefined],
    ['different ids', 'a', 'b'],
  ])(
    "[T-3] two asks made at once in two closures, under %s: each closure's Harness writes pi's storage, and pi refuses the second's commit with a plain Error; the retry answers both",
    async (_, first, second) => {
      const { models, asked } = tellerModels();
      const object = objectOf(bank, async () => 'moved 5');
      const pi = withPi({ models, agent: { model } });
      const both = (ctx: restate.SessionContext) =>
        Promise.allSettled([
          pi(ctx, ({ ask }) => ask('Hello', first === undefined ? undefined : { requestId: first })),
          pi(ctx, ({ ask }) => ask('Good morning', second === undefined ? undefined : { requestId: second })),
        ]);
      const outcomes = await object.run('inv1', both).result;
      expect(outcomes[0]).toEqual({
        status: 'fulfilled',
        value: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      });
      expect(outcomes[1]?.status).toBe('rejected');
      const refused = (outcomes[1] as PromiseRejectedResult).reason as Error;
      expect(refused.message).toMatch(/^ID \d+ already belongs to /);
      expect(refused).not.toBeInstanceOf(restate.TerminalError);
      expect(asked).toEqual(['Hello']);
      // Restate retries the invocation: the retry finds the first submission, and makes the second's.
      const retried = await object.run('inv1', both).result;
      expect(retried.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(asked).toEqual(second === undefined ? ['Hello'] : ['Hello', 'Good morning']);
    },
  );

  it('[T-3] lets one closure ask and another read the messages in the same invocation', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const said = await object.run('inv1', async (ctx) => {
      await pi(ctx, ({ ask }) => ask('Hello'));
      return historyOn(pi)(ctx);
    }).result;
    expect(said).toEqual(['user: Hello', 'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.']);
  });

  it("[T-11] says the run's reason, and not the provider's message, in the TerminalError of a failed turn; the message is on the span `withPi.ask`", async () => {
    const models = createModels();
    models.setProvider(fakeProvider('teller', 'teller', () => unavailable('401 Incorrect API key provided')));
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model }, settings: { retry: { enabled: false } } }));
    const spans: Span[] = [];
    const error = (await object
      .run('inv1', (ctx) => chat(ctx, 'Hello'), { spans })
      .result.catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect(error.message).toBe('unanswered: model_error');
    expect(spans).toEqual([
      { name: 'model teller/teller', failure: '401 Incorrect API key provided' },
      {
        name: 'withPi.ask',
        failure: expect.stringMatching(/^unanswered: model_error: .*401 Incorrect API key provided/),
      },
    ]);
  });

  it("[T-11] bounds the provider's message on the span to 1000 characters", async () => {
    const models = createModels();
    const long = `500 ${'x'.repeat(5000)}`;
    models.setProvider(fakeProvider('teller', 'teller', () => unavailable(long)));
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model }, settings: { retry: { enabled: false } } }));
    const spans: Span[] = [];
    const error = (await object
      .run('inv1', (ctx) => chat(ctx, 'Hello'), { spans })
      .result.catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('unanswered: model_error');
    expect(spans.map((s) => s.name)).toEqual(['model teller/teller', 'withPi.ask']);
    expect(spans[1]!.failure).toMatch(/^unanswered: model_error: 500 x+…$/);
    expect(spans[1]!.failure!.length).toBe('unanswered: model_error: '.length + 1000 + 1);
  });

  it('[T-11] opens no span `withPi.ask` for a turn that is answered', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const spans: Span[] = [];
    await object.run('inv1', (ctx) => chatOn(withPi({ models, agent: { model } }))(ctx, 'Hello'), { spans }).result;
    expect(spans).toEqual([{ name: 'model teller/teller' }]);
  });

  it('[T-39] makes each model request a span `model <provider>/<model id>` and each tool call a span `tool <name>`, in the order pi makes them; the turn is the same', async () => {
    const { models, asked } = tellerModels();
    const { object, calls } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await object.run(
      'inv1',
      (ctx) => chatOn(withPi({ models, agent: { model } }))(ctx, 'Please move 5 from 1 to 2'),
      {
        spans,
      },
    ).result;
    expect(spans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool transfer' },
      { name: 'model teller/teller' },
    ]);
    expect(answer).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);
  });

  it("[T-39] nests the spans a tool opens under its call's span, and a turn's spans under the span the closure runs in", async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [ledger(ctx)] });
    const spans: Span[] = [];
    const answer = await object.run('inv1', (ctx) => ctx.span('outer', () => pi(ctx, ({ ask }) => ask('audit'))), {
      spans,
    }).result;
    expect(answer).toBe('Done: audited');
    expect(spans).toEqual([
      { name: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
      { name: 'tool audit', parent: 'outer' },
      { name: 'ledger', parent: 'tool audit' },
      { name: 'model teller/teller', parent: 'outer' },
    ]);
  });

  it('[T-39] two tool calls of one reply, at work at once: a span each, and what each opens is under its own', async () => {
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) =>
        context.messages.at(-1)!.role === 'user'
          ? callTools([
              ['first', {}],
              ['second', {}],
            ])
          : say('both done'),
      ),
    );
    const object = objectOf(bank, async () => 'moved 5');
    let atWork = 0;
    let most = 0;
    const working = (ctx: restate.SessionContext, name: string) =>
      defineTool({
        name,
        description: 'Works a while.',
        parameters: obj({}),
        execute: async () => {
          most = Math.max(most, ++atWork);
          await new Promise((resolve) => setTimeout(resolve, 50));
          await ctx.span(`inner ${name}`, async () => undefined);
          atWork--;
          return { output: [{ type: 'text', text: `${name} done` }] };
        },
      });
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [working(ctx, 'first'), working(ctx, 'second')] });
    const spans: Span[] = [];
    expect(await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Do both')), { spans }).result).toBe('both done');
    expect(most).toBe(2);
    expect(spans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool first' },
      { name: 'tool second' },
      { name: 'inner first', parent: 'tool first' },
      { name: 'inner second', parent: 'tool second' },
      { name: 'model teller/teller' },
    ]);
  });

  it("[T-39] a tool that throws: its span ends with the tool's error, and the model gets the error result as without spans", async () => {
    const models = createModels();
    const results: string[] = [];
    models.setProvider(
      fakeProvider('teller', 'teller', (context) => {
        const last = context.messages.at(-1)!;
        if (last.role === 'user') return callTools([['broken', {}]]);
        results.push(textOf(last.content));
        return say('it broke');
      }),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, tools: () => [throwing('broken', new Error('the tool broke'))] });
    const spans: Span[] = [];
    expect(await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Break it')), { spans }).result).toBe('it broke');
    expect(results).toEqual(['<harness>\n[error] the tool broke\n</harness>']);
    expect(spans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool broken', failure: 'the tool broke' },
      { name: 'model teller/teller' },
    ]);
  });

  it("[T-39] a model request that fails: its span ends with the provider's error, bounded to 1000 characters", async () => {
    const models = createModels();
    const long = `500 ${'y'.repeat(5000)}`;
    models.setProvider(fakeProvider('teller', 'teller', () => unavailable(long)));
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model }, settings: { retry: { enabled: false } } }));
    const spans: Span[] = [];
    await object.run('inv1', (ctx) => chat(ctx, 'Hello'), { spans }).result.catch(() => undefined);
    expect(spans[0]!.name).toBe('model teller/teller');
    expect(spans[0]!.failure).toBe(`${long.slice(0, 1000)}…`);
  });

  it("[T-11] returns the text of the submission's answer: a round whose tool ends the run answers with that reply's text", async () => {
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) =>
        context.messages.at(-1)!.role === 'toolResult'
          ? say('asked again')
          : callTools([['finish', {}]], 'Finishing now.'),
      ),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const finish = defineTool({
      name: 'finish',
      description: 'End the turn.',
      parameters: obj({}),
      execute: async () => ({ output: [{ type: 'text', text: 'the tool output' }], control: { terminate: true } }),
    });
    const pi = withPi({ models, agent: { model }, tools: () => [finish] });
    const answer = await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Hello'))).result;
    expect(answer).toBe('Finishing now.');
    // The run ended at the tool's result, which is the conversation's last message.
    expect((await object.run('read', historyOn(pi)).result).at(-1)).toBe('toolResult: the tool output');
  });

  it('[A-47] answers a tool that throws, a TerminalError included, with an error result the model sees, and the turn goes on', async () => {
    const results: unknown[] = [];
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) => {
        const last = context.messages.at(-1)!;
        if (last.role === 'user')
          return callTools([
            ['close', {}],
            ['audit', {}],
          ]);
        results.push(...context.messages.filter((m) => m.role === 'toolResult'));
        return say('The account could not be closed.');
      }),
    );
    const { object, calls } = bankDyingIn(bank, []);
    const pi = withPi({
      models,
      agent: { model },
      tools: () => [
        throwing('close', new restate.TerminalError('the account is frozen')),
        throwing('audit', new Error('the auditor is out')),
      ],
    });
    const answer = await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Close my account'))).result;
    expect(answer).toBe('The account could not be closed.');
    expect(calls).toHaveLength(0);
    // Each throw, a TerminalError as a plain Error, is an error result with the error's message, and nothing else.
    expect(results).toEqual([
      expect.objectContaining({
        toolName: 'close',
        isError: true,
        content: [{ type: 'text', text: '<harness>\n[error] the account is frozen\n</harness>' }],
      }),
      expect.objectContaining({
        toolName: 'audit',
        isError: true,
        content: [{ type: 'text', text: '<harness>\n[error] the auditor is out\n</harness>' }],
      }),
    ]);
  });

  it('[T-11][A-46] keeps the agent a conversation was created with: a factory with another model or instructions on a key that chatted changes nothing', async () => {
    const systems: string[] = [];
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) => {
        // pi renders the agent's instructions as a section of a system message.
        systems.push(JSON.stringify(context.messages.flatMap((m) => (m.role === 'system' ? [m.sections] : []))));
        return teller(context);
      }),
    );
    models.setProvider(
      fakeProvider('echo', 'echo', (context) => say(`echo: ${textOf(context.messages.at(-1)!.content)}`)),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const first = chatOn(withPi({ models, agent: { model, instructions: 'Answer in French.' } }));
    const other = chatOn(
      withPi({ models, agent: { model: { provider: 'echo', modelId: 'echo' }, instructions: 'Answer in Dutch.' } }),
    );
    const told = 'Ask me to "move 5 from 1 to 2", or to "audit" the books.';
    expect(await object.run('inv1', (ctx) => first(ctx, 'Hello')).result).toBe(told);
    expect(await object.run('inv2', (ctx) => other(ctx, 'Hello')).result).toBe(told);
    expect(systems).toHaveLength(2);
    expect(systems[1]).toMatch(/Answer in French\./);
    expect(systems[1]).not.toMatch(/Dutch/);
  });

  it.each([
    ['a key that chatted', true],
    ["a key that never chatted: the conversation is created with the factory's agent first", false],
  ] as const)(
    "[A-46] pi's configure on the root, through harness(), changes a conversation's agent, on %s: the next turn uses the new model, with the factory's instructions",
    async (_how, chatted) => {
      const systems: string[] = [];
      const models = createModels();
      models.setProvider(fakeProvider('teller', 'teller', teller));
      models.setProvider(
        fakeProvider('echo', 'echo', (context) => {
          systems.push(JSON.stringify(context.messages.flatMap((m) => (m.role === 'system' ? [m.sections] : []))));
          return say(`echo: ${textOf(context.messages.at(-1)!.content)}`);
        }),
      );
      const object = objectOf(bank, async () => 'moved 5');
      const agent = { model, instructions: 'Answer briefly.' };
      const pi = withPi({ models, agent });
      const chat = chatOn(pi);
      // As the `reconfigure` handler of packages/examples/docs/pi-teller.ts.
      const reconfigure = (ctx: restate.SessionContext, modelId: string) =>
        pi(ctx, async ({ harness }) => {
          const root = await (await harness()).root(BACKGROUND_CONTEXT, { agent });
          await root.configure({ model: { provider: modelId, modelId } }, BACKGROUND_CONTEXT);
        });
      const first = chatted ? await object.run('inv1', (ctx) => chat(ctx, 'Hello')).result : 'Ask me first';
      expect(first).toMatch(/^Ask me/);
      await object.run('inv2', (ctx) => reconfigure(ctx, 'echo')).result;
      expect(await object.run('inv3', (ctx) => chat(ctx, 'Hello')).result).toBe('echo: Hello');
      expect(systems.at(-1)).toMatch(/Answer briefly\./);
    },
  );
});

/**
 * A model of an 8000-token window whose every answer is long (600 words), so that a few turns pass pi's compaction
 * thresholds. A summarization request (its last message pi's `<conversation>` transcript) takes `summaryMs`, any other
 * `replyMs`; each ends as aborted if its signal aborts first. `requests` records each request: its invocation, whether
 * it summarizes, and how it ended.
 */
function longAnswers(summaryMs: number, replyMs: number) {
  const requests: { inv: string; summary: boolean; how?: 'answered' | 'aborted' }[] = [];
  const at = { inv: '' };
  const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller', contextWindow: 8000 }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context, options) => {
    faux.appendResponses([reply]);
    const summary = textOf(context.messages.at(-1)!.content).startsWith('<conversation>');
    const request: (typeof requests)[number] = { inv: at.inv, summary };
    requests.push(request);
    request.how = await new Promise<'answered' | 'aborted'>((resolve) => {
      const timer = setTimeout(() => resolve('answered'), summary ? summaryMs : replyMs);
      options?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve('aborted');
      });
    });
    return say('word '.repeat(600));
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, requests, at };
}

/** pi's compaction settings scaled to the 8000-token window: background above 8000 - 1000 - 4000 tokens. */
const SCALED = { reserveTokens: 1000, keepRecentTokens: 500, backgroundTokens: 4000 };

/**
 * `turns` turns on one key, each in an invocation of its own, under `compaction`, the model as `longAnswers`; with
 * `idle`, the closure awaits pi's `Harness.waitForIdle` after `ask`. The requests, in order.
 */
async function turnsOf(
  turns: number,
  compaction: { reserveTokens: number; keepRecentTokens: number; backgroundTokens: number },
  { summaryMs = 300, replyMs = 0, idle = false } = {},
) {
  const { models, requests, at } = longAnswers(summaryMs, replyMs);
  const pi = withPi({ models, agent: { model: { provider: 'teller', modelId: 'teller' } }, settings: { compaction } });
  const object = objectOf(bank, async () => 'moved 5');
  for (let i = 1; i <= turns; i++) {
    at.inv = `inv${i}`;
    const answer = await object.run(at.inv, (ctx) =>
      pi(ctx, async ({ ask, harness }) => {
        const answered = await ask(`Turn ${i}`);
        if (idle) await (await harness()).waitForIdle(BACKGROUND_CONTEXT);
        return answered;
      }),
    ).result;
    expect(answer).toMatch(/^word /);
  }
  await new Promise((resolve) => setTimeout(resolve, summaryMs + 100));
  return requests;
}

describe("pi's compaction, at the closure's end", () => {
  it('[A-48] a background compaction still running when the closure ends is aborted, and run again by the next turn; past `contextWindow - reserveTokens` pi compacts inside the turn', async () => {
    const requests = await turnsOf(12, SCALED);
    const summaries = requests.filter((r) => r.summary);
    const first = summaries.findIndex((r) => r.how === 'answered');
    const cut = summaries.slice(0, first);
    // From the first turn past the background threshold, one summarization request per turn, each cut off.
    expect(cut.length).toBeGreaterThanOrEqual(4);
    expect(cut.every((r) => r.how === 'aborted')).toBe(true);
    expect(new Set(cut.map((r) => r.inv)).size).toBe(cut.length);
    // Then a turn whose context passes the blocking threshold waits for its compaction, which is answered.
    expect(first).toBeGreaterThan(0);
    expect(summaries.slice(first).every((r) => r.how === 'answered')).toBe(true);
    expect(requests.filter((r) => !r.summary).every((r) => r.how === 'answered')).toBe(true);
  }, 20_000);

  it('[A-48] a background compaction that finishes before the turn ends completes', async () => {
    // The turn's own request outlasts the summary.
    const summaries = (await turnsOf(8, SCALED, { summaryMs: 50, replyMs: 300 })).filter((r) => r.summary);
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    expect(summaries.every((r) => r.how === 'answered')).toBe(true);
  }, 20_000);

  it("[A-48] pi's Harness.waitForIdle in the closure does not wait for a background compaction: it is aborted all the same", async () => {
    const summaries = (await turnsOf(8, SCALED, { idle: true })).filter((r) => r.summary);
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    expect(summaries.every((r) => r.how === 'aborted')).toBe(true);
  }, 20_000);

  it('[A-48] with `backgroundTokens: 0`, pi compacts inside the turn that passes `contextWindow - reserveTokens`: the summary is answered', async () => {
    const summaries = (await turnsOf(8, { reserveTokens: 5000, keepRecentTokens: 500, backgroundTokens: 0 })).filter(
      (r) => r.summary,
    );
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    expect(summaries.every((r) => r.how === 'answered')).toBe(true);
  });
});

describe("the examples' history (packages/examples/docs/pi-teller.ts)", () => {
  it("returns the user's and the assistant's messages with their text, and a row per tool call, without pi's system prompt and the tools' results", async () => {
    const { models } = tellerModels();
    const { object } = bankDyingIn(bank, []);
    const model = { provider: 'teller', modelId: 'teller' };
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    // As the example's `history`.
    const shown = (ctx: restate.SessionContext) =>
      pi(ctx, async ({ messages }) =>
        (await messages()).flatMap((m) => {
          if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
          if (m.role !== 'assistant') return [];
          return m.content.flatMap((c) => {
            if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
            return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
          });
        }),
      );
    await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    expect(await object.run('read', shown).result).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
    ]);
  });
});

/** The Stop example's views (packages/examples/docs/turns-stop.ts): the turns so far, and a stop of one with no answer. */
const turns = (ctx: restate.ViewContext) => ctx.db.query('SELECT id, message, answer FROM turns ORDER BY rowid');
async function stop(ctx: restate.ViewContext, id: string) {
  const open = await ctx.db.get('SELECT 1 FROM turns WHERE id = ? AND answer IS NULL', [id]);
  if (open === undefined) throw new restate.TerminalError(`no turn ${id} without an answer here`);
  ctx.cancel(id);
}

describe("the Stop example's turns table (packages/examples/docs/turns-stop.ts)", () => {
  it('lists a running turn in a view, cancels it from a view by its id, and refuses an id that is not a running turn of the key', async () => {
    const answering = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller' }] });
    faux.setResponses([
      async () => {
        asked.resolve();
        await answering.promise;
        return say('a long poem');
      },
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const pi = withPi({ models, agent: { model: { provider: 'teller', modelId: 'teller' } } });
    const object = objectOf(bank, async () => 'moved 5');
    // As the example's `chat`, with its schema created here.
    const chat = async (ctx: restate.SessionContext, message: string) => {
      await ctx.db.execute(
        'CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, message TEXT NOT NULL, answer TEXT)',
      );
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id, message) VALUES (?, ?)', [ctx.request.id, message]);
      const answer = await pi(ctx, ({ ask }) => ask(message));
      await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.request.id]);
      return answer;
    };
    const run = object.run('inv1', (ctx) => chat(ctx, 'Write a long poem'));
    await asked.promise;
    expect(await object.read((ctx) => turns(ctx))).toEqual([
      { id: 'inv1', message: 'Write a long poem', answer: null },
    ]);
    await expect(object.read((ctx) => stop(ctx, 'inv_other'))).rejects.toThrow(/no turn inv_other without an answer/);
    await object.read((ctx) => stop(ctx, 'inv1'));
    answering.resolve();
    expect(await run.result).toBe('a long poem');
    expect(await object.read((ctx) => turns(ctx))).toEqual([
      { id: 'inv1', message: 'Write a long poem', answer: 'a long poem' },
    ]);
    // A turn that has its answer is not stopped.
    await expect(object.read((ctx) => stop(ctx, 'inv1'))).rejects.toThrow(/no turn inv1 without an answer/);
  });
});

describe('keptModels', () => {
  // pi-durable cancels a deferred response as it stops a run after a cancellation, when the stop signal has
  // aborted: the cancel request is kept alive, with no stop signal joined to the caller's.
  it("cancels a deferred response in ctx.working, with the caller's own signal, after the stop signal aborted", async () => {
    let working = false;
    const received: { signal: AbortSignal | undefined; working: boolean }[] = [];
    const provider = fakeProvider('teller', 'teller', teller);
    const models = createModels();
    models.setProvider(
      new Proxy(provider, {
        get(target, name, receiver) {
          const value = Reflect.get(target, name, receiver) as unknown;
          if (name !== 'cancelDeferred' || typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            received.push({ signal: (args[2] as { signal?: AbortSignal } | undefined)?.signal, working });
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }),
    );
    const stopped = new AbortController();
    stopped.abort(new restate.CancelledError());
    const ctx = {
      stoppable: <T>(fn: (signal: AbortSignal) => Promise<T>) => fn(stopped.signal),
      working: async <T>(fn: () => Promise<T>) => {
        working = true;
        try {
          return await fn();
        } finally {
          working = false;
        }
      },
      span: <T>(_name: string, fn: () => Promise<T>) => fn(),
    } as unknown as restate.SessionContext;
    const caller = new AbortController();
    const model = models.getModel('teller', 'teller')!;
    await keptModels(ctx, models).cancelDeferred(model, { id: 'job' } as never, { signal: caller.signal });
    expect(received).toEqual([{ signal: caller.signal, working: true }]);
    expect(received[0]!.signal).toBe(caller.signal);
  });
});
