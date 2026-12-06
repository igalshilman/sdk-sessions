// pi through `withPi`, rule by rule (docs/semantics.md, sections 3 to 6): each
// test names the rules and assumptions it asserts. The model is scripted per
// request, and may hold a request open until the attempt's stop signal aborts
// it, so that an attempt can end, or the invocation be cancelled, during it.
// The assumptions about pi (A-15 to A-20, A-34, A-38, A-41) are asserted on
// pi-durable and pi-ai as installed.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as restate from '@restatedev/sessions';
import { BACKGROUND_CONTEXT, createContextKey, withContextValue } from '@earendil-works/chord/context';
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { int, obj } from '@earendil-works/pi-schema';
import {
  createRegistry,
  DEFAULT_RESTART_LIMIT,
  DEFAULT_RETRY_POLICY,
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  StorageRequestError,
  type TaskId,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { database } from '@restatedev/sessions/internal';
import { abortLeft, keptModels, keptTools, openSqlKvStorage, withPi } from '@restatedev/agents/pi';
import { callTools, say, textOf, unavailable } from './fakes/pi.ts';
import { bankDyingIn, type Call, objectOf, until } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'pi_rules_bank', handlers: {} });
const model = { provider: 'teller', modelId: 'teller' };
type Models = ReturnType<typeof createModels>;

/** A model request as the scripted model saw it: its last message, its user messages, and how it ended. */
interface Request {
  last: string;
  users: number;
  how?: 'answered' | 'aborted';
}

/**
 * pi models `teller/teller`, whose reply to request `n` (from 1) `respond` gives, given the request's signal: each
 * request noted in `requests`. A reply that rejects (the signal aborted) ends the request as aborted.
 */
function scripted(
  respond: (context: TranscriptContext, signal: AbortSignal | undefined, n: number) => Promise<AssistantMessage>,
) {
  const requests: Request[] = [];
  const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context, options) => {
    // Each reply queues the next: every request is answered.
    faux.appendResponses([reply]);
    const request: Request = {
      last: textOf(context.messages.at(-1)!.content),
      users: context.messages.filter((m) => m.role === 'user').length,
    };
    requests.push(request);
    try {
      const message = await respond(context, options?.signal, requests.length);
      request.how = 'answered';
      return message;
    } catch {
      request.how = 'aborted';
      // The faux provider sees the signal aborted and ends the stream as aborted.
      return say('');
    }
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, requests };
}

/** A reply that never comes: it rejects once `signal` aborts. */
const hang = (signal: AbortSignal | undefined) =>
  new Promise<AssistantMessage>((_resolve, reject) => {
    if (signal?.aborted) reject(signal.reason as Error);
    signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
  });

/** The teller's reply: `transfer` asked for a "move", `audit` for an "audit", and the tool's result reported. */
const tell = (context: TranscriptContext): AssistantMessage => {
  const last = context.messages.at(-1)!;
  const text = textOf(last.content);
  if (last.role === 'toolResult') return say(`Done: ${text}`);
  if (/move/i.test(text)) return callTools([['transfer', { from: 1, to: 2, amount: 5 }]], 'On it.');
  if (/audit/i.test(text)) return callTools([['audit', {}]]);
  return say(`You said: ${text}`);
};

/** The teller, answering at once. */
const teller = () => scripted(async (context) => tell(context));

/** `transfer`, which calls `books` with an idempotency key of the request and the call; `replay` as given. */
const transferOf = (ctx: restate.SessionContext, replay: 'safe' | 'unsafe' = 'safe') =>
  defineTool({
    name: 'transfer',
    description: 'Move money.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay,
    execute: async (args, { callId }) => {
      const moved = await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` }).transfer(args);
      return { output: [{ type: 'text', text: moved }] };
    },
  });

/** `audit`, which notes each run in `audits`. */
const auditOf = (audits: string[]) =>
  defineTool({
    name: 'audit',
    description: 'Audit the books.',
    parameters: obj({}),
    replay: 'safe',
    execute: async () => {
      audits.push('audit');
      return { output: [{ type: 'text', text: 'audited' }] };
    },
  });

/** The root conversation's messages as `role: text`, without pi's system prompt. */
const said = (messages: readonly { role: string; content: Parameters<typeof textOf>[0] }[]) =>
  messages.flatMap((m) => (m.role === 'system' ? [] : [`${m.role}: ${textOf(m.content)}`]));

/** The history, read through `withPi` in a handler of its own. */
const historyOf = (object: ReturnType<typeof objectOf>, id = 'read') =>
  object.run(id, (ctx) => withPi({ models: createModels() })(ctx, async ({ messages }) => said(await messages())))
    .result;

/** The request ids of the live inputs in the key's pi storage, read through a read-only Harness in a handler. */
const liveInputs = (object: ReturnType<typeof objectOf>, id = 'look') =>
  object.run(id, async (ctx) => {
    const harness = await Harness.open(
      await openSqlKvStorage(ctx.db),
      { models: createModels(), registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    );
    try {
      const { submissions } = await harness.inspect(BACKGROUND_CONTEXT);
      return submissions.flatMap((s) => (s.type === 'input' ? [s.requestId] : []));
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  }).result;

/** The tables of the key's database, read in a handler of its own. */
const tablesOf = async (object: ReturnType<typeof objectOf>) =>
  (
    await object.run('tables', (ctx) =>
      ctx.db.values("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
    ).result
  )
    .flat()
    .map(String);

/** Runs attempts of invocation `id` and ends each once its model request is out, `times` times. */
async function cutOff(
  object: ReturnType<typeof objectOf>,
  requests: Request[],
  id: string,
  handler: (ctx: restate.SessionContext) => Promise<unknown>,
  times: number,
) {
  for (let n = 0; n < times; n++) {
    const from = requests.length;
    const attempt = object.run(id, handler);
    await until(() => requests.length > from && requests.at(-1)!.how === undefined, 'a model request out');
    attempt.kill();
    await until(() => requests.at(-1)!.how !== undefined, 'the request’s end');
  }
}

/**
 * `Harness.open`, spied: `onWait(record)` runs as each `submission.wait` of a root conversation resolves, before its
 * caller goes on; each wait's outcome is noted in `waits`.
 */
function spyWaits(onWait: () => void = () => {}) {
  const waits: unknown[] = [];
  const real = Harness.open.bind(Harness);
  const spy = vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    const harness = await real(storage, options, context);
    const root = harness.root.bind(harness);
    harness.root = async (...args: Parameters<typeof root>) => {
      const conversation = await root(...args);
      const submit = conversation.submit.bind(conversation);
      conversation.submit = async (...given: Parameters<typeof submit>) => {
        const submission = await submit(...given);
        const wait = submission.wait.bind(submission);
        submission.wait = async (...on: Parameters<typeof wait>) => {
          try {
            const record = await wait(...on);
            waits.push(record.status);
            onWait();
            return record;
          } catch (error) {
            waits.push(error);
            throw error;
          }
        };
        return submission;
      };
      return conversation;
    };
    return harness;
  });
  return { waits, [Symbol.dispose]: () => spy.mockRestore() };
}

/** A tiny base delay: pi waits it (doubled per failure) before it asks again. */
const retrying = (models: Models) => withPi({ models, agent: { model }, settings: { retry: { baseDelayMs: 1 } } });

/** `transfer`, replay-safe, awaiting its call of `books` in `ctx.suspendable`. */
const suspendingTransferOf = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move money.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay: 'safe',
    execute: async (args, { callId }) => {
      const call = ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` });
      const moved = await ctx.suspendable(() => call.transfer(args));
      return { output: [{ type: 'text', text: moved }] };
    },
  });

/** inv1 submits a transfer under `requestId`, and dies in the tool's call: its run is left, then inv2 asks under `hello`. */
async function leftBy(requestId: string | undefined) {
  const { models } = teller();
  const { object, calls, inTool } = bankDyingIn(bank, [1]);
  const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
  const first = object.run('inv1', (ctx) =>
    pi(ctx, async ({ harness }) => {
      const root = await (await harness()).root(BACKGROUND_CONTEXT, { agent: { model } });
      const input = { type: 'input' as const, content: 'Please move 5 from 1 to 2' };
      await root.submit(requestId === undefined ? input : { ...input, requestId }, BACKGROUND_CONTEXT);
      return new Promise(() => {});
    }),
  );
  await inTool(1);
  first.kill();
  const answer = await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hello', { requestId: 'hello' }))).result;
  return { answer, calls };
}

/**
 * inv1 opens the root and an ownerless conversation through `harness()`, submits `message` to each under a request id
 * of its own, and is killed once `cut` holds: both runs are left. Then inv2 asks `Hi` under `hi`.
 */
async function leftInTwo(models: Models, message: string, object: ReturnType<typeof objectOf>, cut: () => boolean) {
  const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
  const first = object.run('inv1', (ctx) =>
    pi(ctx, async ({ harness }) => {
      const opened = await harness();
      const root = await opened.root(BACKGROUND_CONTEXT, { agent: { model } });
      const other = await opened.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model } },
        BACKGROUND_CONTEXT,
      );
      await root.submit({ type: 'input', content: message, requestId: 'a' }, BACKGROUND_CONTEXT);
      await other.submit({ type: 'input', content: message, requestId: 'b' }, BACKGROUND_CONTEXT);
      return new Promise(() => {});
    }),
  );
  await until(cut, 'both runs cut off');
  first.kill();
  return object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hi', { requestId: 'hi' }))).result;
}

/** inv1 asks `Hello` under `a`, then the transfer under `b`, and dies in the transfer's call. */
async function diesInSecond() {
  const { models, requests } = teller();
  const { object, calls, inTool } = bankDyingIn(bank, [1]);
  const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
  const first = object.run('inv1', (ctx) =>
    pi(ctx, async ({ ask }) => [
      await ask('Hello', { requestId: 'a' }),
      await ask('Please move 5 from 1 to 2', { requestId: 'b' }),
    ]),
  );
  await inTool(1);
  first.kill();
  return { object, pi, requests, calls };
}

/** A registry with the extension `bank`: `transfer`. */
function bankRegistry(ctx: restate.SessionContext) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
  return registry;
}

/** inv1 dies in its tool's call, the tool installed at the top of the closure: its run is cut off in the call. */
async function cutInTool() {
  const { models, requests } = teller();
  const { object, calls, inTool } = bankDyingIn(bank, [1]);
  const pi = withPi({ models, agent: { model } });
  const first = object.run('inv1', (ctx) =>
    pi(ctx, ({ ask, registry }) => {
      registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
      return ask('Please move 5 from 1 to 2');
    }),
  );
  await inTool(1);
  first.kill();
  return { object, calls, requests, pi };
}

/**
 * A turn through the pieces, as a Harness wired by hand runs it: pi's Harness on `openSqlKvStorage(db)` (by default
 * `ctx.db`), `abortLeft` on `db` if `left`, the message submitted under `requestId`, its answer read back as `ask`
 * does; the run's status.
 */
async function byHand(
  ctx: restate.SessionContext,
  {
    models,
    db = ctx.db,
    registry = createRegistry(),
    left = false,
  }: { models: Models; db?: restate.Database; registry?: ReturnType<typeof createRegistry>; left?: boolean },
  message: string,
  requestId: string,
) {
  const harness = await Harness.open(
    await openSqlKvStorage(db),
    { models: keptModels(ctx, models), registry: keptTools(ctx, registry) },
    BACKGROUND_CONTEXT,
  );
  try {
    if (left) await abortLeft(ctx, harness, BACKGROUND_CONTEXT, db);
    const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model } });
    const input = { type: 'input' as const, content: message, requestId };
    const settled = await (await root.submit(input, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    if (settled.type === 'input' && settled.status === 'done') {
      await root.entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, BACKGROUND_CONTEXT);
    }
    return settled.status;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

/** Two closures: `Hello` under `a`, then the transfer under `b`. */
const twoClosures = (pi: ReturnType<typeof withPi>) => async (ctx: restate.SessionContext) => [
  await pi(ctx, ({ ask }) => ask('Hello', { requestId: 'a' })),
  await pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'b' })),
];

/** The same two turns through the pieces, without `abortLeft`. */
const twoByHand = (models: Models) => async (ctx: restate.SessionContext) => [
  await byHand(ctx, { models, registry: bankRegistry(ctx) }, 'Hello', 'a'),
  await byHand(ctx, { models, registry: bankRegistry(ctx) }, 'Please move 5 from 1 to 2', 'b'),
];

/** pi models `teller/teller`: the first request fails as a provider error pi does not retry, later ones answer. */
const firstFails = () =>
  scripted(async (context, _signal, n) =>
    n === 1 ? unavailable('400 Bad Request: the prompt is malformed') : tell(context),
  );

/** The key's live submissions, as `[request id, status]`, read through a read-only Harness in a handler. */
const liveSubmissions = (object: ReturnType<typeof objectOf>, id = 'look') =>
  object.run(id, async (ctx) => {
    const harness = await Harness.open(
      await openSqlKvStorage(ctx.db),
      { models: createModels(), registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    );
    try {
      const { submissions } = await harness.inspect(BACKGROUND_CONTEXT);
      return submissions.map((s) => [s.requestId, s.status]);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  }).result;

/** How `p` stands after `ms`: its value, its error's message, or 'pending'. */
const after = (p: Promise<unknown>, ms: number) =>
  Promise.race([
    p.then(
      (value) => value,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    ),
    new Promise((resolve) => setTimeout(() => resolve('pending'), ms)),
  ]);

/** A tool that parks until `wakeAt()` on its first run, and answers on the run after its wake. */
/** The signal a parked `audit` waits for. */
const Wake = defineSignal({ name: 'test.wake', version: 1, schema: obj({}) });

/** A tool that parks on the signal `Wake` on its first run (its task id in `tasks`), and answers once woken. */
const parking = (runs: string[], tasks: TaskId[] = []) =>
  defineTool({
    name: 'audit',
    description: 'Audit the books.',
    parameters: obj({}),
    replay: 'safe',
    execute: async (_args, api) => {
      if (api.wake === undefined) {
        runs.push('parked');
        tasks.push(api.taskId);
        return { kind: 'sleep', signals: [Wake.key('wake')] };
      }
      runs.push('woken');
      return { output: [{ type: 'text', text: 'audited' }] };
    },
  }) as ToolRegistration;

/** Waits until pi's storage holds the parked task as `sleeping`, read by a view: the park is committed. */
async function parkCommitted(object: ReturnType<typeof objectOf>) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = await object.read((ctx) =>
      ctx.db.values("SELECT count(*) FROM restate_pi_tasks WHERE status = 'sleeping'"),
    );
    if (Number(rows.flat()[0]) === 1) return;
    if (Date.now() >= deadline) throw new Error('waited 10000ms for the park to be committed');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('withPi: the closure', () => {
  it('[T-1] calls the `tools` option once per call, before the closure runs, also when the closure only reads', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const order: string[] = [];
    const pi = withPi({
      models: createModels(),
      tools: (ctx) => {
        order.push('tools');
        return [transferOf(ctx)];
      },
    });
    await object.run('read', (ctx) =>
      pi(ctx, async ({ messages }) => {
        order.push('closure');
        return messages();
      }),
    ).result;
    expect(order).toEqual(['tools', 'closure']);
  });

  it('[T-6] messages() on a key never written writes pi’s storage tables, where a plain read writes nothing', async () => {
    const control = objectOf(bank, async () => 'moved 5');
    await control.run('read', (ctx) => ctx.db.values('SELECT 1')).result;
    expect(control.map.size).toBe(0);
    const object = objectOf(bank, async () => 'moved 5');
    let writes = 0;
    const read = object.run('read', (ctx) => withPi({ models: createModels() })(ctx, ({ messages }) => messages()), {
      onSync: async () => void writes++,
    });
    expect(await read.result).toEqual([]);
    // pi's storage migrations, committed by a read.
    expect(writes).toBeGreaterThan(0);
    expect(object.map.size).toBeGreaterThan(0);
    expect((await tablesOf(object)).filter((t) => t.startsWith('restate_pi_')).length).toBeGreaterThan(0);
  });

  it('[T-7] takes a handler’s context only: messages() in a view fails, as pi’s storage cannot open there', async () => {
    const { models } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => withPi({ models, agent: { model } })(ctx, ({ ask }) => ask('Hello'))).result;
    const pi = withPi({ models: createModels() });
    await expect(
      object.read((ctx) => pi(ctx as unknown as restate.SessionContext, ({ messages }) => messages())),
    ).rejects.toThrow(/transaction is not a function/);
  });

  it('[T-9] owns tables prefixed `restate_pi_` and `restate_withpi_writer`, which names the invocation; the message’s request id is the invocation id by default', async () => {
    const { models } = teller();
    const { object, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    // inv1 dies in its tool's call: its input stays live, under its request id.
    const first = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    first.kill();
    expect(await liveInputs(object)).toEqual(['inv1']);
    const tables = await tablesOf(object);
    expect(tables.length).toBeGreaterThan(0);
    // Every table but the database's own.
    expect(
      tables.filter((t) => !t.startsWith('restate_pi_') && !t.startsWith('_') && !t.startsWith('sqlite_')),
    ).toEqual(['restate_withpi_writer']);
    expect(await object.run('writer', (ctx) => ctx.db.query('SELECT * FROM restate_withpi_writer')).result).toEqual([
      { singleton: 1, invocation: 'inv1' },
    ]);
  });

  it('[T-16] records the writer in pi’s own commits: a turn makes as many commits as pi opened without `abortLeft`', async () => {
    const { models } = teller();
    /** The commits of each of three turns on a fresh key: hand-wired, without `abortLeft`, or through `withPi`. */
    const commitsOf = async (how: 'pieces' | 'withPi') => {
      const object = objectOf(bank, async () => 'moved 5');
      const pi = withPi({ models, agent: { model } });
      const counts: number[] = [];
      for (const [id, message] of [
        ['inv1', 'Hello'],
        ['inv2', 'Again'],
        ['inv3', 'Once more'],
      ] as const) {
        let commits = 0;
        await object.run(
          id,
          async (ctx) => {
            if (how === 'withPi') return pi(ctx, ({ ask }) => ask(message));
            const harness = await Harness.open(
              await openSqlKvStorage(ctx.db),
              { models: keptModels(ctx, models), registry: keptTools(ctx, createRegistry()) },
              BACKGROUND_CONTEXT,
            );
            try {
              const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model } });
              const input = { type: 'input' as const, content: message, requestId: ctx.request.id };
              const settled = await (await root.submit(input, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
              if (settled.type === 'input' && settled.status === 'done') {
                await root.entries(
                  { minEntryId: settled.answer, maxEntryId: settled.answer },
                  1,
                  undefined,
                  BACKGROUND_CONTEXT,
                );
              }
              return settled.status;
            } finally {
              await harness.close(BACKGROUND_CONTEXT);
            }
          },
          { onSync: async () => void commits++ },
        ).result;
        counts.push(commits);
      }
      return counts;
    };
    const pieces = await commitsOf('pieces');
    expect(await commitsOf('withPi')).toEqual(pieces);
  });
});

describe('withPi: harness()', () => {
  it("[T-10] opens one Harness per closure, on the `context` option, with the author's models and registry wrapped", async () => {
    const { models } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const context = withContextValue(createContextKey<string>('test'), 'mine', BACKGROUND_CONTEXT);
    const real = Harness.open.bind(Harness);
    const opened: Parameters<typeof Harness.open>[] = [];
    const spy = vi.spyOn(Harness, 'open').mockImplementation(async (...args) => {
      opened.push(args);
      return real(...args);
    });
    try {
      const same = await object.run('inv1', (ctx) =>
        withPi({ models, agent: { model }, context })(
          ctx,
          async ({ harness }) => (await harness()) === (await harness()),
        ),
      ).result;
      expect(same).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(opened).toHaveLength(1);
    const [, options, given] = opened[0]!;
    expect(given).toBe(context);
    expect(options.models).not.toBe(models);
    expect(options.settings).toEqual({ restartLimit: Infinity });
  });

  it('[T-10] closes the Harness and rejects when aborting a left run fails', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const real = Harness.open.bind(Harness);
    const closes: unknown[] = [];
    const spy = vi.spyOn(Harness, 'open').mockImplementation(async (...args) => {
      const harness = await real(...args);
      vi.spyOn(harness, 'inspect').mockRejectedValue(new Error('the inspect failed'));
      const close = harness.close.bind(harness);
      harness.close = async (context) => {
        closes.push('close');
        return close(context);
      };
      return harness;
    });
    try {
      const run = object.run('inv1', (ctx) => withPi({ models: createModels() })(ctx, ({ harness }) => harness()));
      await expect(run.result).rejects.toThrow('the inspect failed');
    } finally {
      spy.mockRestore();
    }
    expect(closes).toEqual(['close']);
  });
});

describe('withPi: a turn across attempts', () => {
  it('[T-12][A-15] a retry after the run ended answers from storage, without a model request', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const chat = (ctx: restate.SessionContext) => withPi({ models, agent: { model } })(ctx, ({ ask }) => ask('Hello'));
    expect(await object.run('inv1', chat).result).toBe('You said: Hello');
    expect(await object.run('inv1', chat).result).toBe('You said: Hello');
    expect(requests).toHaveLength(1);
    expect((await historyOf(object)).filter((m) => m.startsWith('user: '))).toEqual(['user: Hello']);
  });

  it('[A-15] a submission under a request id the conversation holds returns the stored one, and writes nothing', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    let writes = 0;
    const seen = await object.run(
      'inv1',
      (ctx) =>
        withPi({ models, agent: { model } })(ctx, async ({ harness }) => {
          const root = await (await harness()).root(BACKGROUND_CONTEXT, { agent: { model } });
          const input = { type: 'input' as const, content: 'Hello', requestId: ctx.request.id };
          const first = await root.submit(input, BACKGROUND_CONTEXT);
          await first.wait(BACKGROUND_CONTEXT);
          const before = writes;
          const again = await root.submit({ ...input, content: 'Hello again' }, BACKGROUND_CONTEXT);
          const record = await again.wait(BACKGROUND_CONTEXT);
          return { written: writes - before, same: again.id === first.id, status: record.status };
        }),
      { onSync: async () => void writes++ },
    ).result;
    expect(seen).toEqual({ written: 0, same: true, status: 'done' });
    expect(requests).toHaveLength(1);
    expect(await historyOf(object)).toEqual(['user: Hello', 'assistant: You said: Hello']);
  });

  it("[A-19] stores the input, and has its commit acked, before the run's first model request", async () => {
    let inFlight = 0;
    let image: Map<string, Uint8Array> | undefined;
    let pending = -1;
    const object = objectOf(bank, async () => 'moved 5');
    const { models } = scripted(async (context) => {
      // What is durable as the request starts: no commit in flight, and the bytes as they are.
      pending = inFlight;
      image = new Map(object.map);
      return tell(context);
    });
    await object.run('inv1', (ctx) => withPi({ models, agent: { model } })(ctx, ({ ask }) => ask('Hello')), {
      // Each commit's ack takes a while: one that pi did not wait for is still in flight at the request.
      onSync: async () => {
        inFlight++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
      },
    }).result;
    expect(pending).toBe(0);
    const durable = objectOf(bank, async () => 'moved 5');
    for (const [k, v] of image!) durable.map.set(k, v);
    expect(await historyOf(durable)).toEqual(['user: Hello']);
    expect(await liveInputs(durable)).toEqual(['inv1']);
  });

  it('[T-14][A-16] runs a tool not declared replay-safe, cut off, no more: the model gets an "interrupted" error result', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx, 'unsafe')] });
    const chat = (ctx: restate.SessionContext) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toMatch(/^Done: .*interrupted and may have partially run/s);
    expect(calls).toHaveLength(1);
    expect(requests.map((r) => r.last)).toEqual([
      'Please move 5 from 1 to 2',
      expect.stringMatching(/interrupted and may have partially run/),
    ]);
  });

  it('[T-14][A-16] runs a cut-off call declared replay-safe no more once the current tool is not', async () => {
    const { models } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    let attempts = 0;
    const pi = withPi({
      models,
      agent: { model },
      // Safe in the attempt that is cut off, not in its retry.
      tools: (ctx) => [transferOf(ctx, ++attempts === 1 ? 'safe' : 'unsafe')],
    });
    const chat = (ctx: restate.SessionContext) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toMatch(/interrupted and may have partially run/);
    expect(calls).toHaveLength(1);
  });

  it('[T-15][A-18] retries a retryable model error in the attempt, and once the policy gives up, ends with a TerminalError', async () => {
    const { models, requests } = scripted(async () => unavailable('503 Service Unavailable'));
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, settings: { retry: { baseDelayMs: 1 } } });
    const run = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: /);
    // The request and the policy's 3 retries, all in this attempt.
    expect(requests).toHaveLength(1 + DEFAULT_RETRY_POLICY.maxRetries);
  });

  it('[T-15] retries a retryable model error in the attempt, and answers once a request does', async () => {
    const { models, requests } = scripted(async (context, _signal, n) =>
      n === 1 ? unavailable('503 Service Unavailable') : tell(context),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, settings: { retry: { baseDelayMs: 1 } } });
    expect(await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Hello'))).result).toBe('You said: Hello');
    expect(requests).toHaveLength(2);
  });

  it('[T-15] ends a model error pi does not deem retryable with a TerminalError, at its first request', async () => {
    const { models, requests } = scripted(async () => unavailable('400 Bad Request: the prompt is malformed'));
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, settings: { retry: { baseDelayMs: 1 } } });
    const run = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    expect(requests).toHaveLength(1);
  });

  it('[A-18] pi’s default retry policy: 3 retries from a base delay of 2 s', () => {
    expect(DEFAULT_RETRY_POLICY).toMatchObject({ enabled: true, maxRetries: 3, baseDelayMs: 2000 });
  });
});

describe('withPi: a model request cut off by the attempt’s end', () => {
  it('[T-13][A-18] cut off four times, ends the turn with a TerminalError, and the attempt after asks nothing', async () => {
    const { models, requests } = scripted((_context, signal) => hang(signal));
    const object = objectOf(bank, async () => undefined);
    const chat = (ctx: restate.SessionContext) => retrying(models)(ctx, ({ ask }) => ask('Hello'));
    await cutOff(object, requests, 'inv1', chat, 4);
    const fifth = object.run('inv1', chat);
    await expect(fifth.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(fifth.result).rejects.toThrow(/^unanswered: interrupted/);
    expect(requests.map((r) => r.how)).toEqual(['aborted', 'aborted', 'aborted', 'aborted']);
  });

  it('[T-13][A-18] cut off three times, is requested again, and the fourth request answers', async () => {
    const { models, requests } = scripted((context, signal, n) =>
      n <= 3 ? hang(signal) : Promise.resolve(tell(context)),
    );
    const object = objectOf(bank, async () => undefined);
    const chat = (ctx: restate.SessionContext) => retrying(models)(ctx, ({ ask }) => ask('Hello'));
    await cutOff(object, requests, 'inv1', chat, 3);
    expect(await object.run('inv1', chat).result).toBe('You said: Hello');
    // Not resent as it was: each is a new request of the same message.
    expect(requests).toEqual([
      { last: 'Hello', users: 1, how: 'aborted' },
      { last: 'Hello', users: 1, how: 'aborted' },
      { last: 'Hello', users: 1, how: 'aborted' },
      { last: 'Hello', users: 1, how: 'answered' },
    ]);
  });

  it('[T-13][T-15][A-18] shares the count with model errors: an error and three cut-offs end the turn', async () => {
    const { models, requests } = scripted((_context, signal, n) =>
      n === 1 ? Promise.resolve(unavailable('503 Service Unavailable')) : hang(signal),
    );
    const object = objectOf(bank, async () => undefined);
    const chat = (ctx: restate.SessionContext) => retrying(models)(ctx, ({ ask }) => ask('Hello'));
    // The first attempt: an error, retried by pi in the attempt, and that request cut off.
    const first = object.run('inv1', chat);
    await until(() => requests.length === 2, 'the retried request');
    first.kill();
    await until(() => requests[1]!.how !== undefined, 'the request’s end');
    await cutOff(object, requests, 'inv1', chat, 2);
    const last = object.run('inv1', chat);
    await expect(last.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(last.result).rejects.toThrow(/^unanswered: interrupted/);
    expect(requests).toHaveLength(4);
  });
});

describe('withPi: runs another invocation left (abortLeft)', () => {
  it.each(['inv1', 'inv2', 'inv2:compaction', 'mine'])(
    '[T-16] aborts the run of an input another invocation left, whatever its request id (%s): its tool call is not run again',
    async (requestId) => {
      const { answer, calls } = await leftBy(requestId);
      expect(answer).toBe('You said: Hello');
      expect(calls).toHaveLength(1);
    },
  );

  it('[T-16] aborts the runs of two conversations another invocation left in their model requests: neither asks the model again', async () => {
    const { models, requests } = scripted(async (context, signal, n) => (n <= 2 ? hang(signal) : tell(context)));
    const object = objectOf(bank, async () => 'moved 5');
    const answer = await leftInTwo(models, 'Hello', object, () => requests.length === 2);
    expect(answer).toBe('You said: Hi');
    expect(requests.map((r) => [r.last, r.how])).toEqual([
      ['Hello', 'aborted'],
      ['Hello', 'aborted'],
      ['Hi', 'answered'],
    ]);
  });

  it('[T-16] aborts the runs of two conversations another invocation left in their tool calls: neither calls its tool again', async () => {
    const { models, requests } = teller();
    const { object, calls } = bankDyingIn(bank, [1]);
    const answer = await leftInTwo(models, 'Please move 5 from 1 to 2', object, () => calls.length === 2);
    expect(answer).toBe('You said: Hi');
    expect(calls).toHaveLength(2);
    expect(requests.map((r) => r.last)).toEqual(['Please move 5 from 1 to 2', 'Please move 5 from 1 to 2', 'Hi']);
  });

  it('[T-16] keeps the run of an input without a request id: pi resumes it', async () => {
    const { calls } = await leftBy(undefined);
    expect(calls).toHaveLength(2);
  });

  it('[T-16] keeps the run of an earlier attempt of the same invocation, whatever its request id: pi resumes it', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const submitted = (ctx: restate.SessionContext) =>
      pi(ctx, async ({ harness }) => {
        const root = await (await harness()).root(BACKGROUND_CONTEXT, { agent: { model } });
        const input = { type: 'input' as const, content: 'Please move 5 from 1 to 2', requestId: 'mine' };
        const record = await (await root.submit(input, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
        return record.status;
      });
    const first = object.run('inv1', submitted);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', submitted).result).toBe('done');
    expect(calls).toHaveLength(2);
    expect(requests.map((r) => r.last)).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
  });

  it('[T-16] aborts a run left by pi opened without `abortLeft`, whose writer is not recorded, even under this invocation’s id', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    // inv1 opens pi by hand, without `abortLeft`, and submits under inv2's id; it dies in its tool's call.
    const first = object.run('inv1', async (ctx) => {
      const harness = await Harness.open(
        await openSqlKvStorage(ctx.db),
        { models: keptModels(ctx, models), registry: keptTools(ctx, bankRegistry(ctx)) },
        BACKGROUND_CONTEXT,
      );
      const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model } });
      const input = { type: 'input' as const, content: 'Please move 5 from 1 to 2', requestId: 'inv2' };
      await root.submit(input, BACKGROUND_CONTEXT);
      return new Promise(() => {});
    });
    await inTool(1);
    first.kill();
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    expect(await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hello', { requestId: 'hello' }))).result).toBe(
      'You said: Hello',
    );
    expect(calls).toHaveLength(1);
    expect(requests.slice(1)).toEqual([{ last: 'Hello', users: 2, how: 'answered' }]);
  });

  it('[T-16] aborts in a retry a run another invocation left, when no earlier attempt wrote pi', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext, message: string) => pi(ctx, ({ ask }) => ask(message));
    const left = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    left.kill();
    // inv2's first attempt ends before it opens pi.
    const before = object.run('inv2', () => new Promise(() => {}));
    before.kill();
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toBe('You said: Hello');
    expect(calls).toHaveLength(1);
    expect(requests.slice(1)).toEqual([{ last: 'Hello', users: 2, how: 'answered' }]);
  });

  it('[T-16] an invocation that aborted a run another left, then wrote and crashed: its retry keeps its own run, and answers', async () => {
    const { models, requests } = teller();
    // inv1 dies in its tool's call, and so does inv2's first attempt.
    const { object, calls, inTool } = bankDyingIn(bank, [1, 2]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const left = object.run('inv1', chat);
    await inTool(1);
    left.kill();
    const first = object.run('inv2', chat);
    await inTool(2);
    first.kill();
    expect(await object.run('inv2', chat).result).toBe('Done: moved 5');
    // inv1's call once; inv2's twice, under one idempotency key: its retry resumed its run.
    expect(calls.map(([, call]) => call.idempotencyKey?.split(':')[0])).toEqual(['inv1', 'inv2', 'inv2']);
    expect(new Set(calls.slice(1).map(([, call]) => call.idempotencyKey)).size).toBe(1);
    expect(requests.map((r) => [r.last, r.users])).toEqual([
      ['Please move 5 from 1 to 2', 1],
      ['Please move 5 from 1 to 2', 2],
      ['moved 5', 2],
    ]);
  });

  it('[T-16] a Harness wired by hand on a named database, given to `abortLeft` too: a retry keeps its own run, and answers', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const turn = (ctx: restate.SessionContext) =>
      byHand(
        ctx,
        { models, db: database(ctx.db, 'pi'), registry: bankRegistry(ctx), left: true },
        'Please move 5 from 1 to 2',
        ctx.request.id,
      );
    const first = object.run('inv1', turn);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', turn).result).toBe('done');
    expect(calls).toHaveLength(2);
    expect(requests.map((r) => r.last)).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    // The row is in the database pi's storage is on, and the key's own database has none.
    const rows = await object.run('rows', async (ctx) => [
      await database(ctx.db, 'pi').query('SELECT invocation FROM restate_withpi_writer'),
      await ctx.db.values("SELECT name FROM sqlite_master WHERE name LIKE 'restate_%'"),
    ]).result;
    expect(rows).toEqual([[{ invocation: 'inv1' }], []]);
  });
});

describe('withPi: the writer row and commits', () => {
  it.each(['in the second closure’s tool call', 'between the two closures'] as const)(
    '[T-16] a retry whose earlier attempt recorded the writer makes as many commits as the same retry without `abortLeft`: a crash %s',
    async (where) => {
      const retried = async (how: 'withPi' | 'by hand') => {
        const { models } = teller();
        const { object, inTool } = bankDyingIn(bank, [1]);
        const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
        const between = Promise.withResolvers<void>();
        const first = object.run(
          'inv1',
          where === 'between the two closures'
            ? async (ctx) => {
                await pi(ctx, ({ ask }) => ask('Hello', { requestId: 'a' }));
                between.resolve();
                return new Promise(() => {});
              }
            : twoClosures(pi),
        );
        await (where === 'between the two closures' ? between.promise : inTool(1));
        first.kill();
        const writer = await object.run('writer', (ctx) =>
          ctx.db.values('SELECT invocation FROM restate_withpi_writer'),
        ).result;
        let commits = 0;
        const answers = await object.run('inv1', how === 'withPi' ? twoClosures(pi) : twoByHand(models), {
          onSync: async () => void commits++,
        }).result;
        return { writer, answers, commits };
      };
      const pieces = await retried('by hand');
      const through = await retried('withPi');
      expect(through.writer).toEqual([['inv1']]);
      expect(pieces.answers).toEqual(['done', 'done']);
      expect(through.answers).toEqual(['You said: Hello', 'Done: moved 5']);
      expect(through.commits).toBe(pieces.commits);
    },
  );

  it('[T-6][T-16] an attempt that opened pi for writing and has written nothing records the writer at its next open of pi’s storage: messages() in another closure makes a commit', async () => {
    const { models } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Hello'))).result;
    /**
     * The commits of a closure that only opens `harness()`, if `opened`, and then of `messages()` in a closure of
     * its own, in one attempt.
     */
    const commitsOf = (id: string, opened: boolean) => {
      let commits = 0;
      return object.run(
        id,
        async (ctx) => {
          if (opened) await pi(ctx, async ({ harness }) => void (await harness()));
          const before = commits;
          await pi(ctx, ({ messages }) => messages());
          return [before, commits - before];
        },
        { onSync: async () => void commits++ },
      ).result;
    };
    expect(await commitsOf('inv2', false)).toEqual([0, 0]);
    expect(await commitsOf('inv3', true)).toEqual([0, 1]);
    expect(
      await object.run('writer', (ctx) => ctx.db.values('SELECT invocation FROM restate_withpi_writer')).result,
    ).toEqual([['inv3']]);
  });

  it.each([
    ['no `invocation` column: the check’s read', '(note TEXT)', /no such column: invocation/],
    [
      'no `singleton` key: the first writing commit',
      '(invocation TEXT)',
      /ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint/,
    ],
  ])(
    '[T-9][T-16] a table of the key named `restate_withpi_writer` with another shape fails the turn, before a model request: %s',
    async (_, columns, error) => {
      const { models, requests } = teller();
      const object = objectOf(bank, async () => 'moved 5');
      const run = object.run('inv1', async (ctx) => {
        await ctx.db.execute(`CREATE TABLE restate_withpi_writer ${columns}`);
        return withPi({ models, agent: { model } })(ctx, ({ ask }) => ask('Hello'));
      });
      await expect(run.result).rejects.toThrow(error);
      expect(requests).toHaveLength(0);
    },
  );
});

describe('withPi: asks made at once', () => {
  it('[T-3] two asks made at once, the first fails: the second stays queued and does not settle, also in a retry; the next invocation aborts it', async () => {
    const { models, requests } = firstFails();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const seen: unknown[] = [];
    const handler = (ctx: restate.SessionContext) =>
      pi(ctx, async ({ ask, harness }) => {
        const first = ask('Hello', { requestId: 'a' });
        const second = ask('Again', { requestId: 'b' });
        seen.push(await after(first, 2000));
        seen.push(await after(second, 1000));
        const { submissions } = await (await harness()).inspect(BACKGROUND_CONTEXT);
        seen.push(submissions.map((s) => [s.requestId, s.status]));
        return second;
      });
    const attempt = object.run('inv1', handler);
    await until(() => seen.length === 3, 'the second’s state', 6_000);
    attempt.kill();
    // A retry: the first's id returns its failure, the second's its queued submission.
    const retry = object.run('inv1', handler);
    await until(() => seen.length === 6, 'the retry’s state', 6_000);
    retry.kill();
    const state = ['unanswered: model_error', 'pending', [['b', 'queued']]];
    expect(seen).toEqual([...state, ...state]);
    expect(requests).toHaveLength(1);
    expect(await liveSubmissions(object)).toEqual([['b', 'queued']]);
    // The next invocation aborts it as a run left by another, and is answered; the second message never ran.
    expect(await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hello again'))).result).toBe(
      'You said: Hello again',
    );
    expect(await liveSubmissions(object)).toEqual([]);
    expect(requests.map((r) => [r.last, r.users])).toEqual([
      ['Hello', 1],
      ['Hello again', 2],
    ]);
  }, 15_000);

  it('[T-3] two asks made at once under `Promise.all`, the first fails: the invocation fails with its error, and the next one aborts the second', async () => {
    const { models, requests } = firstFails();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const run = object.run('inv1', (ctx) =>
      pi(ctx, ({ ask }) => Promise.all([ask('Hello', { requestId: 'a' }), ask('Again', { requestId: 'b' })])),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: model_error$/);
    expect(await liveSubmissions(object)).toEqual([['b', 'queued']]);
    expect(await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Hello again'))).result).toBe(
      'You said: Hello again',
    );
    expect(await liveSubmissions(object)).toEqual([]);
    expect(requests.map((r) => [r.last, r.users])).toEqual([
      ['Hello', 1],
      ['Hello again', 2],
    ]);
  });

  it('[T-3] with pi’s `afterFailedRun: "withdraw"`, two asks made at once, the first fails: the second rejects', async () => {
    const { models, requests } = firstFails();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, settings: { afterFailedRun: 'withdraw' } });
    const outcomes = await object.run('inv1', (ctx) =>
      pi(ctx, ({ ask }) => Promise.allSettled([ask('Hello', { requestId: 'a' }), ask('Again', { requestId: 'b' })])),
    ).result;
    expect(outcomes.map((o) => (o.status === 'rejected' ? String(o.reason) : o.value))).toEqual([
      'TerminalError: unanswered: model_error',
      'TerminalError: unanswered: run_failed',
    ]);
    expect(requests).toHaveLength(1);
  });

  it('[T-3] with pi’s `followUpMode: "all"`, three asks made at once: the first runs alone, the other two share the next run and its answer', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model }, settings: { followUpMode: 'all' } });
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, ({ ask }) =>
        Promise.all([
          ask('Hello', { requestId: 'a' }),
          ask('Again', { requestId: 'b' }),
          ask('Once more', { requestId: 'c' }),
        ]),
      ),
    ).result;
    expect(answers).toEqual(['You said: Hello', 'You said: Once more', 'You said: Once more']);
    expect(requests.map((r) => [r.last, r.users])).toEqual([
      ['Hello', 1],
      ['Once more', 3],
    ]);
  });
});

describe('withPi: closures one after the other, across a retry', () => {
  it('[T-12][T-13] a crash during the second closure’s model request; in the retry the first closure stays open after its ask: the second’s run resumes in its Harness, whose end cuts the request off again', async () => {
    // Request 2 is cut off by the crash; request 3, made while the retry's first closure is open, by its end.
    const { models, requests } = scripted((context, signal, n) =>
      n === 2 || n === 3 ? hang(signal) : Promise.resolve(tell(context)),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const pi = retrying(models);
    let attempts = 0;
    const both = async (ctx: restate.SessionContext) => {
      const retry = ++attempts > 1;
      return [
        await pi(ctx, async ({ ask }) => {
          const answer = await ask('Hello', { requestId: 'a' });
          // The closure goes on with other work; meanwhile its Harness runs what pi resumed.
          if (retry) await until(() => requests.length === 3, 'a request while the first closure is open');
          return answer;
        }),
        await pi(ctx, ({ ask }) => ask('Again', { requestId: 'b' })),
      ];
    };
    const first = object.run('inv1', both);
    await until(() => requests.length === 2, 'the second’s request out');
    first.kill();
    await until(() => requests[1]!.how !== undefined, 'the request’s end');
    expect(await object.run('inv1', both).result).toEqual(['You said: Hello', 'You said: Again']);
    expect(requests.map((r) => [r.last, r.users, r.how])).toEqual([
      ['Hello', 1, 'answered'],
      ['Again', 2, 'aborted'],
      ['Again', 2, 'aborted'],
      ['Again', 2, 'answered'],
    ]);
  });

  it('[T-12][T-14] a crash during the second closure’s tool call, its tool installed in that closure only; in the retry the first closure stays open after its ask: the cut-off call runs again in its Harness, which lacks the tool', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model } });
    let attempts = 0;
    const both = async (ctx: restate.SessionContext) => {
      const retry = ++attempts > 1;
      return [
        await pi(ctx, async ({ ask }) => {
          const answer = await ask('Hello', { requestId: 'a' });
          if (retry) await until(() => requests.length === 3, 'a request while the first closure is open');
          return answer;
        }),
        await pi(ctx, ({ ask, registry }) => {
          registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
          return ask('Please move 5 from 1 to 2', { requestId: 'b' });
        }),
      ];
    };
    const first = object.run('inv1', both);
    await inTool(1);
    first.kill();
    expect((await object.run('inv1', both).result)[0]).toBe('You said: Hello');
    // The transfer did not run again: the first closure's Harness answered the call as interrupted, and asked the
    // model with that result while the closure was open.
    expect(calls).toHaveLength(1);
    expect(requests).toHaveLength(3);
    expect((await historyOf(object)).filter((m) => m.startsWith('toolResult: '))).toEqual([
      expect.stringMatching(/interrupted and may have partially run/),
    ]);
  });
});

describe('withPi: request ids', () => {
  it('[T-2][T-3] answers two asks under different ids in one invocation, one after the other: two model requests, the history in order', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [await ask('Hello'), await ask('Again', { requestId: 'again' })]),
    ).result;
    expect(answers).toEqual(['You said: Hello', 'You said: Again']);
    expect(requests).toEqual([
      { last: 'Hello', users: 1, how: 'answered' },
      { last: 'Again', users: 2, how: 'answered' },
    ]);
    expect(await historyOf(object)).toEqual([
      'user: Hello',
      'assistant: You said: Hello',
      'user: Again',
      'assistant: You said: Again',
    ]);
  });

  it('[T-3] answers two asks under different ids made at once: pi runs one turn after the other', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, ({ ask }) => Promise.all([ask('Hello', { requestId: 'a' }), ask('Again', { requestId: 'b' })])),
    ).result;
    expect(answers).toEqual(['You said: Hello', 'You said: Again']);
    expect(requests).toEqual([
      { last: 'Hello', users: 1, how: 'answered' },
      { last: 'Again', users: 2, how: 'answered' },
    ]);
  });

  it.each([
    ['the invocation id', undefined],
    ['an explicit id', 'same'],
  ])(
    "[T-3] answers a second ask under %s in one attempt with the first's answer: one model request, the second message not stored",
    async (_, requestId) => {
      const { models, requests } = teller();
      const object = objectOf(bank, async () => 'moved 5');
      const pi = withPi({ models, agent: { model } });
      const options = requestId === undefined ? undefined : { requestId };
      const answers = await object.run('inv1', (ctx) =>
        pi(ctx, async ({ ask }) => [await ask('Hello', options), await ask('Again', options)]),
      ).result;
      expect(answers).toEqual(['You said: Hello', 'You said: Hello']);
      expect(requests).toHaveLength(1);
      expect(await historyOf(object)).toEqual(['user: Hello', 'assistant: You said: Hello']);
    },
  );

  it("[T-12] a crash during the second of two asks: the retry gets the first's stored answer without a model request, and the second completes once", async () => {
    const { object, pi, requests, calls } = await diesInSecond();
    expect(requests.map((r) => r.last)).toEqual(['Hello', 'Please move 5 from 1 to 2']);
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [
        await ask('Hello', { requestId: 'a' }),
        await ask('Please move 5 from 1 to 2', { requestId: 'b' }),
      ]),
    ).result;
    expect(answers).toEqual(['You said: Hello', 'Done: moved 5']);
    expect(requests.map((r) => r.last)).toEqual(['Hello', 'Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect((await historyOf(object)).filter((m) => m.startsWith('user: '))).toEqual([
      'user: Hello',
      'user: Please move 5 from 1 to 2',
    ]);
  });

  it("[T-12] a crash during the second of two asks made in two closures: the retry gets the first's stored answer, and the second completes once", async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const both = async (ctx: restate.SessionContext) => [
      await pi(ctx, ({ ask }) => ask('Hello', { requestId: 'a' })),
      await pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'b' })),
    ];
    const first = object.run('inv1', both);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', both).result).toEqual(['You said: Hello', 'Done: moved 5']);
    expect(requests.map((r) => [r.last, r.how])).toEqual([
      ['Hello', 'answered'],
      ['Please move 5 from 1 to 2', 'answered'],
      ['moved 5', 'answered'],
    ]);
    expect(calls).toHaveLength(2);
  });

  it('[T-3][T-12] an id that differs between attempts (a random one): the retry keeps the earlier run and submits the message again, two turns, and the tool moves twice', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext) =>
      pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: randomUUID() }));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    // The retry's ask waits for the run of its own, new submission, queued behind the resumed one.
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    // The cut-off call again under its key, then a second transfer under another.
    const keys = calls.map(([, call]) => call.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(requests.map((r) => [r.last, r.users])).toEqual([
      ['Please move 5 from 1 to 2', 1],
      ['moved 5', 1],
      ['Please move 5 from 1 to 2', 2],
      ['moved 5', 2],
    ]);
    expect((await historyOf(object)).filter((m) => m.startsWith('user: '))).toEqual([
      'user: Please move 5 from 1 to 2',
      'user: Please move 5 from 1 to 2',
    ]);
  });

  it('[T-2] a requestId of null, or options of null, is the invocation id', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [
        await ask('Hello', { requestId: null as unknown as string }),
        await ask('Again', null as unknown as undefined),
        await ask('Once more'),
      ]),
    ).result;
    expect(answers).toEqual(['You said: Hello', 'You said: Hello', 'You said: Hello']);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['empty', '', 'Request ID must not be empty'],
    ['with a lone surrogate', 'a\ud800', 'contains a lone surrogate or NUL'],
    ['with NUL', 'a\0b', 'contains a lone surrogate or NUL'],
  ])(
    "[T-2] a requestId %s is refused by pi: ask rejects with pi's StorageRequestError, a plain Error, its message not stored; the next ask in the closure is answered",
    async (_, requestId, refusal) => {
      const { models, requests } = teller();
      const object = objectOf(bank, async () => 'moved 5');
      const pi = withPi({ models, agent: { model } });
      const [failure, next] = await object.run('inv1', (ctx) =>
        pi(ctx, async ({ ask }) => [
          await ask('Hello', { requestId }).catch((error: unknown) => error),
          await ask('Again', { requestId: 'again' }),
        ]),
      ).result;
      expect(failure).toBeInstanceOf(StorageRequestError);
      expect(failure).not.toBeInstanceOf(restate.TerminalError);
      expect((failure as Error).message).toContain(refusal);
      expect(next).toBe('You said: Again');
      expect(requests.map((r) => r.last)).toEqual(['Again']);
      expect(await historyOf(object)).toEqual(['user: Again', 'assistant: You said: Again']);
    },
  );

  it('[T-12][T-16] a retry that makes the same asks in the other order: each finds its own submission', async () => {
    const { object, pi, requests } = await diesInSecond();
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [
        await ask('Please move 5 from 1 to 2', { requestId: 'b' }),
        await ask('Hello', { requestId: 'a' }),
      ]),
    ).result;
    expect(answers).toEqual(['Done: moved 5', 'You said: Hello']);
    expect(requests.map((r) => r.last)).toEqual(['Hello', 'Please move 5 from 1 to 2', 'moved 5']);
  });

  it('[T-12][T-16] a crash during the first of two asks, the retry asking the other first: the cut-off turn is resumed, not aborted', async () => {
    const { models } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const first = object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [
        await ask('Please move 5 from 1 to 2', { requestId: 'a' }),
        await ask('Hello', { requestId: 'b' }),
      ]),
    );
    await inTool(1);
    first.kill();
    const answers = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => [
        await ask('Hello', { requestId: 'b' }),
        await ask('Please move 5 from 1 to 2', { requestId: 'a' }),
      ]),
    ).result;
    expect(answers).toEqual(['You said: Hello', 'Done: moved 5']);
    expect(calls).toHaveLength(2);
    expect((await historyOf(object)).filter((m) => m.startsWith('user: '))).toEqual([
      'user: Please move 5 from 1 to 2',
      'user: Hello',
    ]);
  });

  it("[T-3][A-15] the same explicit id from another invocation gets the stored submission's answer, without a model request", async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const chat = (ctx: restate.SessionContext, message: string) =>
      pi(ctx, ({ ask }) => ask(message, { requestId: 'order-42' }));
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Hello')).result).toBe('You said: Hello');
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Something else')).result).toBe('You said: Hello');
    expect(requests).toHaveLength(1);
    expect(await historyOf(object)).toEqual(['user: Hello', 'assistant: You said: Hello']);
  });

  it('[T-3][T-16] the same explicit id from another invocation, its run left in flight: the run is aborted, and the ask rejects unanswered', async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext) =>
      pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2', { requestId: 'order-42' }));
    const left = object.run('inv1', chat);
    await inTool(1);
    left.kill();
    const again = object.run('inv2', chat);
    await expect(again.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(again.result).rejects.toThrow(/^unanswered: aborted$/);
    expect(calls).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['the invocation ids', undefined, undefined],
    ['explicit ids', 'first', 'second'],
  ])(
    '[C-7][C-10][T-16] a run left by an invocation cancelled while suspended, then a new message, under %s: the left run is not resumed',
    async (_, leftId, nextId) => {
      const { models, requests } = teller();
      const answers: { call: Call; fail: (error: Error) => void }[] = [];
      const object = objectOf(bank, (call) => new Promise((_resolve, reject) => answers.push({ call, fail: reject })));
      const pi = withPi({ models, agent: { model }, tools: (ctx) => [suspendingTransferOf(ctx)] });
      const chat = (ctx: restate.SessionContext, message: string, requestId: string | undefined) =>
        pi(ctx, ({ ask }) => ask(message, requestId === undefined ? undefined : { requestId }));
      const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2', leftId));
      await until(() => answers.length === 1, 'the tool’s call');
      first.kill();
      answers[0]!.fail(new Error('the attempt ended'));
      const retry = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2', leftId), { cancelled: true });
      await expect(retry.result).rejects.toBeInstanceOf(restate.CancelledError);
      expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello', nextId)).result).toBe('You said: Hello');
      expect(answers).toHaveLength(1);
      expect(requests.slice(1)).toEqual([{ last: 'Hello', users: 2, how: 'answered' }]);
    },
  );
});

describe('withPi: tools', () => {
  it('[T-17] an extension named `withPi.tools` installed in the closure replaces the `tools` option’s tools', async () => {
    const { models } = teller();
    const { object, calls } = bankDyingIn(bank, []);
    const audits: string[] = [];
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext, message: string) =>
      pi(ctx, ({ ask, registry }) => {
        registry.install(defineExtension({ name: 'withPi.tools', tools: [auditOf(audits)] }));
        return ask(message);
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toMatch(
      /Tool transfer is not available/,
    );
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Please audit')).result).toBe('Done: audited');
    expect(calls).toHaveLength(0);
    expect(audits).toEqual(['audit']);
  });

  it('[T-17][A-32] a tool installed after harness() opened is offered to the model requests after it', async () => {
    const { models } = teller();
    const { object, calls } = bankDyingIn(bank, []);
    const pi = withPi({ models, agent: { model } });
    const answer = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask, harness, registry }) => {
        await harness();
        registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
        return ask('Please move 5 from 1 to 2');
      }),
    ).result;
    expect(answer).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
  });

  // Not as T-17 says ("a cut-off call the Harness resumes as it opens does not find them"): `Harness.open` counts a
  // restart of each running task, but its scheduler starts paused, and runs them only once something resumes it (a
  // submit, a wait, an abort). So a tool installed after harness(), before the turn's first submit, is found.
  it('[T-17][A-17] a cut-off call runs again only once pi’s scheduler is resumed: a tool installed after harness(), before ask, is found', async () => {
    const { object, calls, requests, pi } = await cutInTool();
    const answer = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask, harness, registry }) => {
        await harness();
        // A while, with the Harness open: nothing runs.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(calls).toHaveLength(1);
        registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
        return ask('Please move 5 from 1 to 2');
      }),
    ).result;
    expect(answer).toBe('Done: moved 5');
    expect(calls).toHaveLength(2);
    expect(requests.map((r) => r.last)).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
  });

  it('[T-17][A-17][A-32] a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted', async () => {
    const { object, calls, requests, pi } = await cutInTool();
    const answer = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask, harness, registry }) => {
        const opened = await harness();
        // The scheduler resumed, the run goes on to its end without the tool; installed only then.
        opened.resume();
        await opened.waitForIdle(BACKGROUND_CONTEXT);
        registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
        return ask('Please move 5 from 1 to 2');
      }),
    ).result;
    expect(answer).toBeTypeOf('string');
    expect(calls).toHaveLength(1);
    // Answered as a call cut off with no replay-safe tool to run it again.
    expect((await historyOf(object))[2]).toMatch(
      /^toolResult: .*Tool transfer was interrupted and may have partially run/s,
    );
    expect(requests).toHaveLength(2);
  });

  it('[A-17] pi’s default restart limit is 5: with it, a tool call cut off 5 times does not run again', async () => {
    expect(DEFAULT_RESTART_LIMIT).toBe(5);
    const { models } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1, 2, 3, 4, 5]);
    // The pieces, with pi's own settings: no restart limit given.
    const chat = (ctx: restate.SessionContext) =>
      (async () => {
        const registry = createRegistry();
        registry.install(defineExtension({ name: 'bank', tools: [transferOf(ctx)] }));
        const harness = await Harness.open(
          await openSqlKvStorage(ctx.db),
          { models: keptModels(ctx, models), registry: keptTools(ctx, registry) },
          BACKGROUND_CONTEXT,
        );
        try {
          const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model } });
          const submission = await root.submit(
            { type: 'input', content: 'Please move 5 from 1 to 2', requestId: ctx.request.id },
            BACKGROUND_CONTEXT,
          );
          await submission.wait(BACKGROUND_CONTEXT);
          return said((await root.context(BACKGROUND_CONTEXT)).messages).at(-1);
        } finally {
          await harness.close(BACKGROUND_CONTEXT);
        }
      })();
    for (let n = 1; n <= 5; n++) {
      const attempt = object.run('inv1', chat);
      await inTool(n);
      attempt.kill();
    }
    expect(await object.run('inv1', chat).result).toMatch(/^assistant: Done: /);
    expect(calls).toHaveLength(5);
  });
});

describe('withPi: cancellation', () => {
  it('[C-1][A-19][C-10] during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one', async () => {
    const { models, requests } = scripted((context, signal, n) =>
      n === 1 ? hang(signal) : Promise.resolve(tell(context)),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const first = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('First')));
    await until(() => requests.length === 1, 'the model request');
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(requests).toEqual([{ last: 'First', users: 1, how: 'aborted' }]);
    expect(await historyOf(object)).toEqual(['user: First']);
    expect(await object.run('inv2', (ctx) => pi(ctx, ({ ask }) => ask('Second'))).result).toBe('You said: Second');
    expect(requests.slice(1)).toEqual([{ last: 'Second', users: 2, how: 'answered' }]);
  });

  it("[C-4][A-20] during a tool's own work: the tool gets the aborted signal, pi waits for it, and the turn ends with the CancelledError without another request", async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const started = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    const work = defineTool({
      name: 'audit',
      description: 'Audit the books.',
      parameters: obj({}),
      execute: async (_args, _api, context) => {
        started.resolve();
        const signal = context.abortSignal!;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        seen.push(signal.reason);
        // Settles a while after the signal: pi waits for it.
        await new Promise((resolve) => setTimeout(resolve, 20));
        seen.push('settled');
        return { output: [{ type: 'text', text: 'stopped' }] };
      },
    });
    const run = object.run('inv1', (ctx) =>
      withPi({ models, agent: { model }, tools: () => [work] })(ctx, ({ ask }) => ask('Please audit')),
    );
    await started.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(seen).toEqual([expect.any(restate.CancelledError), 'settled']);
    expect(requests.filter((r) => r.how === 'answered')).toHaveLength(1);
  });

  it("[C-6] during a tool's call to another object: the call's await fails with the CancelledError, and the turn ends with it, without another request answered", async () => {
    const { models, requests } = teller();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const failed: unknown[] = [];
    const tool = (ctx: restate.SessionContext) =>
      defineTool({
        name: 'transfer',
        description: 'Move money.',
        parameters: obj({ from: int(), to: int(), amount: int() }),
        execute: async (args, { callId }) => {
          try {
            const moved = await ctx
              .rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` })
              .transfer(args);
            return { output: [{ type: 'text', text: moved }] };
          } catch (error) {
            failed.push(error);
            throw error;
          }
        },
      });
    const run = object.run('inv1', (ctx) =>
      withPi({ models, agent: { model }, tools: (c) => [tool(c)] })(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')),
    );
    await inTool(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(failed).toEqual([expect.any(restate.CancelledError)]);
    expect(calls).toHaveLength(1);
    expect(requests.filter((r) => r.how === 'answered')).toHaveLength(1);
  });

  it('[C-7][C-10][T-16] while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run', async () => {
    const { models, requests } = teller();
    const answers: { call: Call; fail: (error: Error) => void }[] = [];
    const object = objectOf(bank, (call) => new Promise((_resolve, reject) => answers.push({ call, fail: reject })));
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [suspendingTransferOf(ctx)] });
    const chat = (ctx: restate.SessionContext, message: string) => pi(ctx, ({ ask }) => ask(message));
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await until(() => answers.length === 1, 'the tool’s call');
    expect(object.open()).toBe(0);
    // Restate suspends the invocation: the attempt ends, and what it awaits fails.
    first.kill();
    answers[0]!.fail(new Error('the attempt ended'));
    // Cancelled while suspended: the next attempt starts with the cancellation owed.
    let writes = 0;
    const retry = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), {
      cancelled: true,
      onSync: async () => void writes++,
    });
    await expect(retry.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(writes).toBe(0);
    expect(answers).toHaveLength(1);
    expect(requests).toHaveLength(1);
    // The turn is left: the next message's run aborts it, and its request holds the cancelled message.
    const next = object.run('inv2', (ctx) => chat(ctx, 'Hello'));
    expect(await next.result).toBe('You said: Hello');
    expect(answers).toHaveLength(1);
    expect(requests.slice(1)).toEqual([{ last: 'Hello', users: 2, how: 'answered' }]);
  });

  it('[C-8][C-10] between two attempts: the retry starts cancelled, fails at pi’s storage open without a model request, and the next message holds the cancelled one', async () => {
    const { models, requests } = scripted((context, signal, n) =>
      n === 1 ? hang(signal) : Promise.resolve(tell(context)),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    const chat = (ctx: restate.SessionContext, message: string) => pi(ctx, ({ ask }) => ask(message));
    await cutOff(object, requests, 'inv1', (ctx) => chat(ctx, 'First'), 1);
    let writes = 0;
    const retry = object.run('inv1', (ctx) => chat(ctx, 'First'), {
      cancelled: true,
      onSync: async () => void writes++,
    });
    await expect(retry.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(writes).toBe(0);
    expect(requests).toHaveLength(1);
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Second')).result).toBe('You said: Second');
    expect(requests.slice(1)).toEqual([{ last: 'Second', users: 2, how: 'answered' }]);
  });

  it('[C-9][A-25] after the run ended, no scope open: ask reads the answer through pi’s storage, which takes the owed cancellation', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    using spied = spyWaits(() => {
      expect(object.open()).toBe(0);
      run.cancel();
    });
    const run = object.run('inv1', (ctx) => withPi({ models, agent: { model } })(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    // The run ended done: only the read after it failed.
    expect(spied.waits).toEqual(['done']);
    expect(requests).toHaveLength(1);
    expect(await historyOf(object)).toEqual(['user: Hello', 'assistant: You said: Hello']);
  });

  it('[C-11][A-38] while pi stores a step, no scope open: its next commit fails with the CancelledError, pi fails the run at once, and the turn ends with the CancelledError', async () => {
    let replied = 0;
    const { models, requests } = scripted(async (context) => {
      replied++;
      return tell(context);
    });
    const audits: string[] = [];
    const object = objectOf(bank, async () => 'moved 5');
    let cancelledAt: number | undefined;
    using spied = spyWaits();
    const run = object.run(
      'inv1',
      (ctx) =>
        withPi({ models, agent: { model }, tools: () => [auditOf(audits)] })(ctx, ({ ask }) => ask('Please audit')),
      {
        // The commit of the model's reply, which calls the tool: no scope is open.
        onSync: async () => {
          if (replied === 1 && cancelledAt === undefined) {
            cancelledAt = object.open();
            run.cancel();
          }
        },
      },
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(cancelledAt).toBe(0);
    // The tool did not start (a scope would have taken the cancellation): pi's next commit did, and pi failed the run.
    expect(audits).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(spied.waits).toEqual([expect.objectContaining({ message: expect.stringMatching(/storage error/) })]);
  });
});

describe('withPi: suspension', () => {
  it("[U-1] a model request's scope is not paused by a ctx.suspendable: it keeps the attempt alive", async () => {
    let ctx: restate.SessionContext | undefined;
    const object = objectOf(bank, async () => 'moved 5');
    const during: number[] = [];
    const { models } = scripted(async (context) => {
      during.push(object.open());
      during.push(await ctx!.suspendable(async () => object.open()));
      return tell(context);
    });
    await object.run('inv1', (c) => {
      ctx = c;
      return withPi({ models, agent: { model } })(c, ({ ask }) => ask('Hello'));
    }).result;
    expect(during).toEqual([1, 1]);
  });

  it('[U-3][A-16] a tool resumed after its ctx.suspendable runs again from its start, under the same call id, and the model is not asked again for its call', async () => {
    const { models, requests } = teller();
    const answers: { call: Call; attempt: number; answer: () => void; fail: (error: Error) => void }[] = [];
    const object = objectOf(
      bank,
      (call, attempt) =>
        new Promise((resolve, reject) =>
          answers.push({ call, attempt, answer: () => resolve('moved 5'), fail: reject }),
        ),
    );
    const before: number[] = [];
    let attempt = 0;
    const transfer = (ctx: restate.SessionContext) =>
      defineTool({
        name: 'transfer',
        description: 'Move money.',
        parameters: obj({ from: int(), to: int(), amount: int() }),
        replay: 'safe',
        execute: async (args, { callId }) => {
          before.push(attempt);
          const call = ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` });
          const moved = await ctx.suspendable(() => call.transfer(args));
          return { output: [{ type: 'text', text: moved }] };
        },
      });
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transfer(ctx)] });
    const chat = (ctx: restate.SessionContext) => {
      attempt++;
      return pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    };
    const first = object.run('inv1', chat);
    await until(() => answers.length === 1, 'the tool’s call');
    first.kill();
    answers[0]!.fail(new Error('the attempt ended'));
    const resumed = object.run('inv1', chat);
    await until(() => answers.length === 2, 'the resumed tool’s call');
    answers[1]!.answer();
    expect(await resumed.result).toBe('Done: moved 5');
    expect(before).toEqual([1, 2]);
    expect(answers[1]!.call.idempotencyKey).toBe(answers[0]!.call.idempotencyKey);
    expect(requests.map((r) => r.last)).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
  });

  it('[U-8][A-34] a tool that parks closes its scope as it returns: while the run waits on the park nothing keeps the attempt alive, and no ctx call is made', async () => {
    const { models, requests } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const runs: string[] = [];
    let writes = 0;
    const pi = withPi({ models, agent: { model }, tools: () => [parking(runs)] });
    const run = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please audit')), {
      onSync: async () => void writes++,
    });
    await until(() => runs.length === 1, 'the park');
    await until(() => object.open() === 0, 'the tool’s scope closed', 1_000);
    // The park's own commit may still be on its way once the scope closed: count from after it.
    await parkCommitted(object);
    const before = writes;
    // A while of the park: nothing is written, and nothing keeps the attempt alive.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(writes).toBe(before);
    expect(object.open()).toBe(0);
    expect(runs).toEqual(['parked']);
    expect(requests).toHaveLength(1);
    // Restate shuts the attempt down after its inactivity timeout.
    run.kill();
  });

  it('[U-8][A-34] an attempt that ends as its tool returns the park, before pi commits it, leaves the task running: the next attempt runs the tool again', async () => {
    const { models } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const runs: string[] = [];
    let endFirst: (() => void) | undefined;
    const audit = defineTool({
      name: 'audit',
      description: 'Audit the books.',
      parameters: obj({}),
      replay: 'safe',
      execute: async () => {
        runs.push('parked');
        // The attempt ends here, as a crash would: pi has not committed the park.
        endFirst?.();
        return { kind: 'sleep', signals: [Wake.key('wake')] };
      },
    }) as ToolRegistration;
    const pi = withPi({ models, agent: { model }, tools: () => [audit] });
    const first = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please audit')));
    endFirst = () => {
      endFirst = undefined;
      first.kill();
    };
    await until(() => runs.length === 1, 'the park');
    const next = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please audit')));
    await until(() => runs.length === 2, 'the tool run again by the next attempt');
    expect(runs).toEqual(['parked', 'parked']);
    next.kill();
  });

  it('[U-8][A-34] a run that waits on a park is reopened by the next attempt, and goes on there once woken', async () => {
    const { models } = teller();
    const object = objectOf(bank, async () => 'moved 5');
    const runs: string[] = [];
    const tasks: TaskId[] = [];
    const pi = withPi({ models, agent: { model }, tools: () => [parking(runs, tasks)] });
    const first = object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please audit')));
    await until(() => runs.length === 1 && object.open() === 0, 'the park, nothing kept alive');
    await parkCommitted(object);
    // Restate shuts the attempt down after its inactivity timeout: nothing kept it alive.
    first.kill();
    const answer = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask, harness }) => {
        const delivered = await (await harness()).signal(tasks[0]!, Wake, 'wake', {}, BACKGROUND_CONTEXT);
        expect(delivered).toBe('delivered');
        return ask('Please audit');
      }),
    ).result;
    expect(answer).toBe('Done: audited');
    expect(runs).toEqual(['parked', 'woken']);
  });
});

describe("pi-ai's Models, as keptModels wraps them", () => {
  /** The methods `keptModels` keeps alive and gives the stop signal, as its OPTIONS = 2 places it. */
  const REQUESTS = [
    'stream',
    'streamSimple',
    'complete',
    'completeSimple',
    'streamDeferred',
    'fetchDeferred',
    'cancelDeferred',
    'generateImages',
    'classify',
  ];

  /** The methods of pi-ai's `Models` as read at 1.8.0 that make no model request. */
  const OTHERS = [
    'constructor',
    'setProvider',
    'deleteProvider',
    'clearProviders',
    'getProviders',
    'getProvider',
    'getModels',
    'getAllModels',
    'getModelsOfType',
    'getModel',
    'getModelOfType',
    'supersedeProviderRefresh',
    'beginProviderRefresh',
    'publishProviderModels',
    'runProviderRefreshPhase',
    'refresh',
    'resolveNetworkRefresh',
    'resolveRefreshCredential',
    'readCredential',
    'checkProviderAuth',
    'checkAuth',
    'getAuthenticatedProviders',
    'getAvailable',
    'getAvailableOfType',
    'getAllAvailable',
    'getAuth',
    'login',
    'logout',
    'requireProvider',
    'requireChatProvider',
    'applyAuth',
  ];

  it('[A-41] has no method beside those read: a new one may be a request keptModels does not know', () => {
    const models = createModels() as unknown as Record<string, unknown>;
    const methods = new Set<string>();
    for (let o: object | null = models; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o) as object) {
      for (const name of Object.getOwnPropertyNames(o)) if (typeof models[name] === 'function') methods.add(name);
    }
    expect([...methods].toSorted()).toEqual([...REQUESTS, ...OTHERS].toSorted());
  });

  it.each(['stream', 'streamSimple', 'complete', 'completeSimple'] as const)(
    '[A-41] passes %s its options third: the provider gets the stop signal there',
    async (method) => {
      const object = objectOf(bank, async () => 'moved 5');
      const signals: (AbortSignal | undefined)[] = [];
      const { models } = scripted((_context, signal) => {
        signals.push(signal);
        return hang(signal);
      });
      const run = object.run('inv1', async (ctx) => {
        const kept = keptModels(ctx, models);
        const m = models.getModel('teller', 'teller')!;
        const context = { messages: [{ role: 'user' as const, content: 'Hello', timestamp: 0 }] };
        if (method === 'stream' || method === 'streamSimple')
          return (await kept[method](m, context, {}).result()).stopReason;
        return (await kept[method](m, context, {})).stopReason;
      });
      await until(() => signals.length === 1, 'the request');
      run.cancel();
      // The cancellation reached the provider through the options' signal, and the request ended as aborted.
      expect(await run.result).toBe('aborted');
      expect(signals[0]!.reason).toBeInstanceOf(restate.CancelledError);
    },
  );
});
