// A handler's `ctx.invocation` against a real Restate server: its storage
// across a retry and a suspension, and the signals it received, read by index
// before and while it waits, again by a retry, and through a process that goes
// away between acting on one and storing the position; the signals it sends,
// awaited until applied; and the docs' example (packages/examples/docs/signals.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { goAway } from '@restatedev/sessions/internal';
import { poll, voter } from '../../examples/docs/signals.ts';
import {
  admin,
  attach,
  call,
  events,
  gate,
  invocationOf,
  isWaiting,
  open,
  outcomes,
  send,
  serve,
  signal,
  skip,
  until,
} from './restate.ts';

/** The invocations whose handler has reached the point the test waits for. */
const reading = new Set<string>();

/** What attempt 1 of `tidies` found in its storage after its writes, by invocation. */
const tidied = new Map<string, unknown>();

const inbox = restate.sessionObject({
  name: 'Inbox',
  schema: ['CREATE TABLE acts (idx INTEGER, step TEXT, attempt INTEGER)'],
  handlers: {
    /** Adds its attempt to what it found stored; attempt 1 fails, attempt 2 suspends on a signal. */
    keeps: async (ctx: restate.SessionContext) => {
      const { storage } = ctx.invocation;
      const seen = (await storage.get<string[]>('seen')) ?? [];
      storage.set('seen', [...seen, `attempt ${ctx.request.attempt}`]);
      if (ctx.request.attempt === 1) throw new Error('once more');
      if (ctx.request.attempt === 2) await ctx.invocation.signal('go').readAt(0);
      return seen;
    },
    /** Sets `a` and `b`, then clears `a`; attempt 1 notes what it then finds, and fails. */
    tidies: async (ctx: restate.SessionContext) => {
      const { storage } = ctx.invocation;
      if (ctx.request.attempt === 1) {
        storage.set('a', 1);
        storage.set('b', 2);
        storage.clear('a');
        tidied.set(ctx.request.id, { keys: await storage.keys(), a: await storage.get('a') });
        throw new Error('once more');
      }
      return { keys: await storage.keys(), a: await storage.get('a'), b: await storage.get('b') };
    },
    /** The first `count` signals named `item`. */
    reads: async (ctx: restate.SessionContext, count: number) =>
      Promise.all(Array.from({ length: count }, (_, i) => ctx.invocation.signal('item').readAt(i))),
    /** Sends `item` to `target`. */
    sends: async (ctx: restate.SessionContext, target: string) => ctx.invocation(target).signal('item').resolve('late'),
    /** Sends `item` to `target`, then waits at a gate the test holds. */
    sendsThenWaits: async (ctx: restate.SessionContext, target: string) => {
      await ctx.invocation(target).signal('item').resolve('applied');
      await ctx.working(() => gate(`sends/${ctx.request.id}`));
    },
    /** Sends `item` to `target`, from a transaction that then rolls back; what the transaction wrote. */
    sendsInTransaction: async (ctx: restate.SessionContext, target: string) => {
      await ctx.db
        .transaction(async (tx) => {
          await tx.execute("INSERT INTO acts VALUES (0, 'rolled back', 1)");
          await ctx.invocation(target).signal('item').resolve('from the transaction');
          throw new restate.TerminalError('roll back');
        })
        .catch(() => {});
      return ctx.db.query('SELECT step FROM acts');
    },
    /** Sends `item` to `target` on every attempt; attempt 1 then fails. */
    sendsOnEachAttempt: async (ctx: restate.SessionContext, target: string) => {
      await ctx.invocation(target).signal('item').resolve(`from attempt ${ctx.request.attempt}`);
      if (ctx.request.attempt === 1) throw new Error('once more');
    },
    /** Marks its start, waits until the invocation is cancelled, then sends `item` to `target` and answers. */
    sendsCancelled: async (ctx: restate.SessionContext, target: string) => {
      reading.add(ctx.request.id);
      await ctx.stoppable((stop) => new Promise((resolve) => stop.addEventListener('abort', resolve)));
      await ctx.invocation(target).signal('item').resolve('after the cancellation');
      return 'sent';
    },
    /** What its own invocation's storage holds under `seen`. */
    peek: async (ctx: restate.SessionContext) => ctx.invocation.storage.get('seen'),
    /** Waits at a gate the test holds, then reads `item` 0 and 1, marking the second read once made. */
    takes: async (ctx: restate.SessionContext) => {
      await ctx.working(() => gate(`takes/${ctx.request.id}`));
      const items = ctx.invocation.signal<string>('item');
      const first = await items.readAt(0);
      const second = items.readAt(1);
      reading.add(ctx.request.id);
      return [first, await second];
    },
    /** Reads `item` 0 and 1; attempt 1 stores what it read and fails. */
    rereads: async (ctx: restate.SessionContext) => {
      const items = ctx.invocation.signal<string>('item');
      const read = [await items.readAt(0), await items.readAt(1)];
      if (ctx.request.attempt === 1) {
        ctx.invocation.storage.set('read', read);
        throw new Error('once more');
      }
      return { first: await ctx.invocation.storage.get('read'), again: read };
    },
    /** Acts on each `step` once by its position in storage; attempt 1 waits at a gate after acting on 1. */
    handles: async (ctx: restate.SessionContext, count: number) => {
      const steps = ctx.invocation.signal<string>('step');
      for (let i = (await ctx.invocation.storage.get<number>('position')) ?? 0; i < count; i++) {
        const step = await steps.readAt(i);
        await ctx.db.execute('INSERT INTO acts VALUES (?, ?, ?)', [i, step, ctx.request.attempt]);
        if (ctx.request.attempt === 1 && i === 1) await ctx.working(() => gate(`handles/${ctx.request.id}`));
        ctx.invocation.storage.set('position', i + 1);
      }
      return ctx.db.query('SELECT idx, step, attempt FROM acts ORDER BY rowid');
    },
  },
});

describe.skipIf(skip)("a handler's ctx.invocation, against a Restate server", () => {
  let close: () => Promise<void>;
  const gates: string[] = [];
  beforeAll(async () => {
    ({ close } = await serve([inbox, poll, voter]));
  });
  afterAll(async () => {
    for (const name of gates) open(name);
    await close?.();
  });

  it('[S-41][A-50] storage survives a retry and a suspension, and another invocation of the key does not see it', async () => {
    const id = await send('Inbox/a/keeps');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await signal(id, 'go', null);
    expect((await attach(id)).body).toEqual(['attempt 1', 'attempt 2']);
    expect(await outcomes(id)).toHaveLength(3);
    expect((await call('Inbox/a/peek')).body).toBeNull();
  });

  it('[S-41][A-50] a cleared key reads null and is gone from keys(), which lists what was set, in the attempt and the next', async () => {
    const id = await send('Inbox/f/tidies');
    expect((await attach(id)).body).toEqual({ keys: ['b'], a: null, b: 2 });
    expect(tidied.get(id)).toEqual({ keys: ['b'], a: null });
  });

  it('[S-42][A-51] a signal sent before the handler reads it and one sent while it waits are read at their indexes', async () => {
    const id = await send('Inbox/b/takes');
    gates.push(`takes/${id}`);
    await until('the handler at its gate', () => isWaiting(`takes/${id}`));
    await signal(id, 'item', 'early');
    open(`takes/${id}`);
    await until('the second read', () => reading.has(id));
    await signal(id, 'item', 'late');
    expect((await attach(id)).body).toEqual(['early', 'late']);
  });

  it('[S-42][A-51] a retried attempt reads the same signals at the same indexes', async () => {
    const id = await send('Inbox/c/rereads');
    await signal(id, 'item', 'first');
    await signal(id, 'item', 'second');
    expect((await attach(id)).body).toEqual({ first: ['first', 'second'], again: ['first', 'second'] });
    expect(await outcomes(id)).toHaveLength(2);
  });

  it('[S-41][S-42] a loop that keeps its position in storage acts again only on the signal whose position its ended attempt had not stored', async () => {
    const id = await send('Inbox/d/handles', 3);
    gates.push(`handles/${id}`);
    for (const step of ['a', 'b', 'c']) await signal(id, 'step', step);
    await until('attempt 1 between acting on step 1 and storing its position', () => isWaiting(`handles/${id}`));
    // The process goes away (a SIGTERM): Restate starts the next attempt at once.
    expect(goAway()).toBe(1);
    expect((await attach(id)).body).toEqual([
      { idx: 0, step: 'a', attempt: 1 },
      { idx: 1, step: 'b', attempt: 1 },
      { idx: 1, step: 'b', attempt: 2 },
      { idx: 2, step: 'c', attempt: 2 },
    ]);
  });

  it("[S-41][S-42][S-43] the docs' poll counts one vote per voter, sent by the voters, across a suspension", async () => {
    const id = await send('poll/lunch/collect', 3);
    const cast = (who: string, choice: string) => call(`voter/${who}/cast`, { invocationId: id, choice });
    await cast('alice', 'pizza');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    // Alice's vote sent again, as a retry of hers would: counted once.
    for (const [who, choice] of [
      ['alice', 'pizza'],
      ['bob', 'sushi'],
      ['carol', 'pizza'],
    ])
      await cast(who!, choice!);
    expect((await attach(id)).body).toEqual([
      { choice: 'pizza', votes: 2 },
      { choice: 'sushi', votes: 1 },
    ]);
  });

  it('[S-43][A-52] a send resolves once Restate applied it: on record before the sender goes on, and read by its target', async () => {
    const target = await send('Inbox/r1/reads', 1);
    const sender = await send('Inbox/s1/sendsThenWaits', target);
    gates.push(`sends/${sender}`);
    await until('the sender past its send', () => isWaiting(`sends/${sender}`));
    const sent = (await events(sender)).filter((e) => e.kind === 'SendSignal');
    expect(sent.map((e) => [e.invocation_id, e.signal_name])).toEqual([[target, 'item']]);
    expect((await attach(target)).body).toEqual(['applied']);
  });

  it('[S-43][A-52] a send to an invocation that already ended resolves, and changes nothing there', async () => {
    await call('Inbox/r2/peek');
    const ended = await invocationOf('Inbox', 'r2', 'peek');
    expect((await call('Inbox/s2/sends', ended)).status).toBe(200);
    expect((await attach(ended)).body).toBeNull();
  });

  it('[S-43] a send from a transaction is not part of its commit: the transaction rolls back, and the signal arrives', async () => {
    const target = await send('Inbox/r3/reads', 1);
    expect((await call('Inbox/s3/sendsInTransaction', target)).body).toEqual([]);
    expect((await attach(target)).body).toEqual(['from the transaction']);
  });

  it('[S-43][A-52] each attempt that sends adds a signal: a retried sender sends twice', async () => {
    const target = await send('Inbox/r4/reads', 2);
    expect((await call('Inbox/s4/sendsOnEachAttempt', target)).status).toBe(200);
    expect((await attach(target)).body).toEqual(['from attempt 1', 'from attempt 2']);
  });

  it('[S-20][S-43] a cancellation of the sender neither refuses nor fails its send', async () => {
    const target = await send('Inbox/r5/reads', 1);
    const sender = await send('Inbox/s5/sendsCancelled', target);
    await until('the sender waiting for its cancellation', () => reading.has(sender));
    await admin(sender, 'cancel');
    expect((await attach(sender)).body).toBe('sent');
    expect((await attach(target)).body).toEqual(['after the cancellation']);
  });
});
