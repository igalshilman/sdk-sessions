// Session objects without a Restate server: their definition, their
// contexts, transactions with sends, and the types users write against.
import assert from 'node:assert/strict';
import * as restate from '@restatedev/sessions';
import { contextOf, invoke, sendSignal } from '@restatedev/sessions/internal';
import { expectTypeOf, test } from 'vitest';
import { fakeHost, type Made, memoryDatabase, sqlAttempt } from './support.ts';

const balanceOf = async (db: restate.DatabaseReader) =>
  (await db.get<{ balance: number }>('SELECT coalesce(sum(amount), 0) AS balance FROM entries'))?.balance ?? 0;

// Lesson 08: a handler that refers to its own object.
const account = restate.sessionObject({
  name: 'account',
  schema: ['CREATE TABLE entries (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)'],
  handlers: {
    deposit: async (ctx, { id, amount }: { id: string; amount: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO entries (id, amount) VALUES (?, ?)', [id, amount]);
      return balanceOf(ctx.db);
    },
    transfer: (ctx, { to, amount }: { to: string; amount: number }) =>
      ctx.db.transaction(async (tx) => {
        const id = ctx.request.id;
        if ((await tx.get('SELECT 1 FROM entries WHERE id = ?', [id])) === undefined) {
          if ((await balanceOf(tx)) < amount) throw new restate.TerminalError('Insufficient funds');
          await tx.execute('INSERT INTO entries (id, amount) VALUES (?, ?)', [id, -amount]);
          tx.send(account, to).deposit({ id, amount });
        }
        return balanceOf(tx);
      }),
    failing: {
      description: 'Rolls back.',
      handler: async (ctx) =>
        ctx.db.transaction(async (tx) => {
          await tx.execute("INSERT INTO entries (id, amount) VALUES ('x', 1)");
          tx.send(account, 'other').deposit({ id: 'x', amount: 1 });
          throw new restate.TerminalError('no');
        }),
    },
    expire: async (ctx) => {
      ctx.send(account, ctx.key, { delay: 1000, idempotencyKey: 'e' }).balance();
    },
  },
  views: {
    balance: async (ctx) => balanceOf(ctx.db),
    contexts: async (ctx) => Object.keys(ctx).toSorted(),
    // A Stop button: it cancels the invocation it is given, beside the handler that runs.
    stop: async (ctx, invocationId: string) => ctx.cancel(invocationId),
  },
});

test('[S-31] a handler commits, and its transaction sends once it committed', async () => {
  const map = new Map<string, Uint8Array>();
  const sends: Made[] = [];
  const ctx = (id: string) => fakeHost({ map, service: 'account', key: 'alice', id, sends });
  assert.equal(await invoke(account, 'deposit', ctx('d1'), { id: 'd1', amount: 10 }), 10);
  assert.equal(await invoke(account, 'transfer', ctx('t1'), { to: 'bob', amount: 4 }), 6);
  assert.deepEqual(sends, [
    {
      service: 'account',
      method: 'deposit',
      key: 'bob',
      parameter: { id: 't1', amount: 4 },
    },
  ]);

  // A new attempt of the same transfer finds it committed: it moves nothing.
  assert.equal(await invoke(account, 'transfer', ctx('t1'), { to: 'bob', amount: 4 }), 6);
  assert.equal(sends.length, 1);
  assert.equal(await invoke(account, 'balance', ctx('v1')), 6);
});

test('[S-31] a transaction that rolls back sends nothing', async () => {
  const map = new Map<string, Uint8Array>();
  const sends: Made[] = [];
  await assert.rejects(invoke(account, 'failing', fakeHost({ map, service: 'account', sends })), /no/);
  assert.deepEqual(sends, []);
  assert.equal(await invoke(account, 'balance', fakeHost({ map, service: 'account' })), 0);
});

test('a send takes its options with the target, and a no-input handler none', async () => {
  const sends: Made[] = [];
  await invoke(account, 'expire', fakeHost({ map: new Map(), service: 'account', key: 'alice', sends }));
  assert.deepEqual(sends, [
    { service: 'account', method: 'balance', key: 'alice', parameter: undefined, idempotencyKey: 'e', delay: 1000 },
  ]);
});

test('[S-5] a context has the key, the request, the database, calls, cancel, working, stoppable, suspendable, span and invocation; a view no sends, working, span or invocation, and reads only', async () => {
  const map = new Map<string, Uint8Array>();
  assert.deepEqual(await invoke(account, 'contexts', fakeHost({ map, service: 'account' })), [
    'cancel',
    'db',
    'key',
    'request',
    'rpc',
  ]);
  const seen = restate.sessionObject({
    name: 'seen',
    handlers: { keys: async (ctx) => ({ ctx: Object.keys(ctx).toSorted(), db: Object.keys(ctx.db).toSorted() }) },
    views: { db: async (ctx) => Object.keys(ctx.db).toSorted() },
  });
  assert.deepEqual(await invoke(seen, 'keys', fakeHost({ map, service: 'seen' })), {
    ctx: ['cancel', 'db', 'invocation', 'key', 'request', 'rpc', 'send', 'span', 'stoppable', 'suspendable', 'working'],
    db: ['execute', 'get', 'query', 'transaction', 'values'],
  });
  assert.deepEqual(await invoke(seen, 'db', fakeHost({ map, service: 'seen' })), ['get', 'query', 'values']);
});

test("a handler's context is frozen", () => {
  assert.ok(Object.isFrozen(sqlAttempt({ map: new Map() }).ctx));
});

test('[S-36] a view cancels an invocation by its id, as given', async () => {
  // One that is no id is the VM's to refuse, with a TerminalError (400): see packages/e2e/test/protocol.test.ts.
  const cancels: string[] = [];
  const id = 'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl';
  await invoke(account, 'stop', fakeHost({ map: new Map(), service: 'account', cancels }), id);
  assert.deepEqual(cancels, [id]);
});

test('a view of a key never written reads empty tables', async () => {
  assert.equal(await invoke(account, 'balance', fakeHost({ map: new Map(), service: 'account', key: 'new' })), 0);
});

test('[S-29] calls: typed, with options with the target; and literal', async () => {
  const calls: Made[] = [];
  const caller = restate.sessionObject({
    name: 'caller',
    handlers: {
      call: async (ctx) => {
        const balance = await ctx.rpc(account, 'bob', { idempotencyKey: `${ctx.request.id}:balance` }).balance();
        const literal = await ctx.rpc<number>({ service: 'account', key: 'bob', handler: 'balance' });
        return [balance, literal];
      },
    },
  });
  const ctx = fakeHost({ map: new Map(), service: 'caller', id: 'c1', calls, answer: () => 5 });
  // A client is no thenable: awaited, it is itself, and calls nothing.
  const awaited = restate.sessionObject({
    name: 'awaited',
    handlers: { client: async (c) => typeof (await Promise.resolve(c.rpc(account, 'bob'))).balance },
  });
  assert.equal(await invoke(awaited, 'client', fakeHost({ map: new Map(), service: 'awaited', calls })), 'function');
  assert.deepEqual(calls, []);
  assert.deepEqual(await invoke(caller, 'call', ctx), [5, 5]);
  assert.deepEqual(calls, [
    { service: 'account', method: 'balance', key: 'bob', parameter: undefined, idempotencyKey: 'c1:balance' },
    { service: 'account', method: 'balance', key: 'bob', parameter: undefined },
  ]);
});

test('an object or workflow needs its key, a service has none', async () => {
  const pricing = restate.service({
    name: 'pricing',
    handlers: { quote: async (_ctx: restate.Context, sku: string) => sku.length },
  });
  const wrong = restate.sessionObject({
    name: 'wrong',
    handlers: {
      noKey: async (ctx) => (ctx.rpc as (target: unknown) => unknown)(account),
      key: async (ctx) => (ctx.rpc as (target: unknown, key: string) => unknown)(pricing, 'k'),
    },
  });
  await assert.rejects(
    invoke(wrong, 'noKey', fakeHost({ map: new Map(), service: 'wrong' })),
    (error: Error) =>
      error instanceof restate.TerminalError && /account is an object: call it with its key/.test(error.message),
  );
  await assert.rejects(
    invoke(wrong, 'key', fakeHost({ map: new Map(), service: 'wrong' })),
    (error: Error) =>
      error instanceof restate.TerminalError && /pricing is a service: call it without a key/.test(error.message),
  );
});

test("a definition refuses state options, which are the session object's own", () => {
  for (const options of [{ state: { preload: true } }, { enableLazyState: false }]) {
    assert.throws(
      () => restate.sessionObject({ name: 'preloads', handlers: { a: async () => 1 }, options }),
      /sets its state options itself/,
    );
  }
});

test('a definition refuses a name of both kinds, and SDK handlers', () => {
  assert.throws(
    () => restate.sessionObject({ name: 'twice', handlers: { a: async () => 1 }, views: { a: async () => 2 } }),
    /a is a handler and a view/,
  );
  assert.throws(
    () =>
      restate.sessionObject({
        name: 'sdk',
        handlers: { a: restate.handlers.object.exclusive(async () => 1) as never },
      }),
    /sdk\.a is an SDK handler/,
  );
});

test('types: contexts are inferred, clients typed by the definition', () => {
  const pricing = restate.service({
    name: 'pricing',
    handlers: { quote: async (_ctx: restate.Context, sku: string) => sku.length },
  });
  restate.sessionObject({
    name: 'typed',
    handlers: {
      plain: async (ctx, text: string) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.SessionContext>();
        expectTypeOf(ctx.rpc(account, 'k').deposit).toEqualTypeOf<
          (input: { id: string; amount: number }) => Promise<number>
        >();
        expectTypeOf(ctx.rpc(account, 'k').balance).toEqualTypeOf<() => Promise<number>>();
        expectTypeOf(ctx.rpc(pricing).quote).toEqualTypeOf<(sku: string) => Promise<number>>();
        expectTypeOf(ctx.send(account, 'k', { delay: 5 }).deposit).toEqualTypeOf<
          (input: { id: string; amount: number }) => void
        >();
        // @ts-expect-error a wrong input
        void ctx.rpc(account, 'k').deposit('x');
        return text;
      },
      withOptions: {
        input: restate.serde.json,
        handler: async (ctx, n: number) => {
          expectTypeOf(ctx).toEqualTypeOf<restate.SessionContext>();
          return n;
        },
      },
    },
    views: {
      read: async (ctx) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ViewContext>();
        expectTypeOf(ctx.db).toEqualTypeOf<restate.DatabaseReader>();
        // @ts-expect-error a view has no sends
        void ctx.send;
        // @ts-expect-error nor writes
        void ctx.db.execute;
        // @ts-expect-error nor an invocation of its own
        void ctx.invocation;
      },
    },
  });
});

test("[S-5][S-34] a view's write fails, rather than vanish", async () => {
  const writer = restate.sessionObject({
    name: 'writer',
    schema: ['CREATE TABLE items (v TEXT)'],
    views: { writing: async (ctx) => ctx.db.query("INSERT INTO items VALUES ('z') RETURNING v") },
  });
  await assert.rejects(
    invoke(writer, 'writing', fakeHost({ map: new Map(), service: 'writer' })),
    (error: Error) => error instanceof restate.TerminalError && /query_only/.test(error.message),
  );
});

test("[S-5] sendSignal from a view's context throws a TerminalError: a view sends nothing", async () => {
  const signalling = restate.sessionObject({
    name: 'signalling',
    views: { signal: async (ctx) => sendSignal(ctx, 'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl', 'go') },
  });
  await assert.rejects(
    invoke(signalling, 'signal', fakeHost({ map: new Map(), service: 'signalling' })),
    (error: Error) => error instanceof restate.TerminalError && /a view writes and sends nothing/.test(error.message),
  );
});

test("[S-41][S-42] on an attempt not served by Restate, ctx.invocation's storage and signals throw a TerminalError", async () => {
  const waiting = restate.sessionObject({
    name: 'waiting',
    handlers: {
      stored: async (ctx) => ctx.invocation.storage.get('next'),
      signalled: async (ctx) => ctx.invocation.signal('go').readAt(0),
    },
  });
  for (const handler of ['stored', 'signalled']) {
    await assert.rejects(
      invoke(waiting, handler, fakeHost({ map: new Map(), service: 'waiting' })),
      (error: Error) =>
        error instanceof restate.TerminalError && /needs an attempt served by Restate/.test(error.message),
    );
  }
});

test("calls: a typed one takes its handler's serdes; a literal one JSON, or those it is given", async () => {
  const bytes = restate.object({
    name: 'bytes',
    handlers: {
      echo: restate.handlers.object.exclusive(
        { input: restate.serde.binary, output: restate.serde.binary },
        async (_ctx: restate.ObjectContext, b: Uint8Array) => b,
      ),
    },
  });
  const made: restate.GenericCall<unknown, unknown>[] = [];
  const host = {
    ...fakeHost({ map: new Map(), service: 'caller' }),
    call: (call: restate.GenericCall<unknown, unknown>) => {
      made.push(call);
      return Object.assign(Promise.resolve(null), { invocationId: Promise.resolve('inv') });
    },
  };
  const ctx = contextOf(host, memoryDatabase());
  await ctx.rpc(bytes, 'b').echo(new Uint8Array([1]));
  await ctx.rpc({ service: 'bytes', key: 'b', handler: 'echo', input: 'x' });
  await ctx.rpc({ service: 'bytes', key: 'b', handler: 'echo', input: 'y', inputSerde: restate.serde.binary });
  assert.deepEqual(
    made.map((c) => [c.inputSerde, c.outputSerde]),
    [
      [restate.serde.binary, restate.serde.binary],
      [restate.serde.json, restate.serde.json],
      [restate.serde.binary, restate.serde.json],
    ],
  );
});
