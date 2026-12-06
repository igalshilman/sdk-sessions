// A handler's `ctx.invocation` against a real Restate server: its storage
// across a retry and a suspension, and the signals it received, read by index
// before and while it waits, again by a retry, through a process that goes
// away between acting on one and storing the position, and under a
// cancellation; and the docs' example (packages/examples/docs/signals.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { flush, goAway, sendSignal } from '@restatedev/sessions/internal';
import { poll } from '../../examples/docs/signals.ts';
import {
  admin,
  attach,
  call,
  causes,
  gate,
  isWaiting,
  open,
  outcomes,
  send,
  serve,
  signal,
  skip,
  until,
} from './restate.ts';

/** The invocations whose handler has made the read the test waits for. */
const reading = new Set<string>();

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
      if (ctx.request.attempt === 2) await ctx.invocation.signal('go').next(0);
      return seen;
    },
    /** What its own invocation's storage holds under `seen`. */
    peek: async (ctx: restate.SessionContext) => ctx.invocation.storage.get('seen'),
    /** Waits at a gate the test holds, then reads `item` 0 and 1, marking the second read once made. */
    takes: async (ctx: restate.SessionContext) => {
      await ctx.working(() => gate(`takes/${ctx.request.id}`));
      const items = ctx.invocation.signal<string>('item');
      const first = await items.next(0);
      const second = items.next(1);
      reading.add(ctx.request.id);
      return [first, await second];
    },
    /** Reads `item` 0 and 1; attempt 1 stores what it read and fails. */
    rereads: async (ctx: restate.SessionContext) => {
      const items = ctx.invocation.signal<string>('item');
      const read = [await items.next(0), await items.next(1)];
      if (ctx.request.attempt === 1) {
        ctx.invocation.storage.set('read', read);
        throw new Error('once more');
      }
      return { first: await ctx.invocation.storage.get('read'), again: read };
    },
    /** Acts on each `step` once by its position in storage; attempt 1 waits at a gate after acting on 1. */
    handles: async (ctx: restate.SessionContext, count: number) => {
      const steps = ctx.invocation.signal<string>('step');
      for (let i = (await ctx.invocation.storage.get<number>('next')) ?? 0; i < count; i++) {
        const step = await steps.next(i);
        await ctx.db.execute('INSERT INTO acts VALUES (?, ?, ?)', [i, step, ctx.request.attempt]);
        if (ctx.request.attempt === 1 && i === 1) await ctx.working(() => gate(`handles/${ctx.request.id}`));
        ctx.invocation.storage.set('next', i + 1);
      }
      return ctx.db.query('SELECT idx, step, attempt FROM acts ORDER BY rowid');
    },
    /** A signal read kept alive, marked once made. */
    waits: async (ctx: restate.SessionContext) => {
      const read = ctx.invocation.signal('never').next(0);
      reading.add(ctx.request.id);
      return ctx.working(() => read);
    },
    /** Sends `item` to `target`, and waits until Restate applied it. */
    item: async (ctx: restate.SessionContext, { target, value }: { target: string; value: string }) => {
      sendSignal(ctx, target, 'item', new TextEncoder().encode(JSON.stringify(value)));
      await flush(ctx);
    },
  },
});

describe.skipIf(skip)("a handler's ctx.invocation, against a Restate server", () => {
  let close: () => Promise<void>;
  const gates: string[] = [];
  beforeAll(async () => {
    ({ close } = await serve([inbox, poll]));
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

  it('[S-42][A-51] a signal sent before the handler reads it and one sent while it waits are read at their indexes, through the admin API and sendSignal', async () => {
    const id = await send('Inbox/b/takes');
    gates.push(`takes/${id}`);
    await until('the handler at its gate', () => isWaiting(`takes/${id}`));
    await signal(id, 'item', 'early');
    open(`takes/${id}`);
    await until('the second read', () => reading.has(id));
    await call('Inbox/b2/item', { target: id, value: 'late' });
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

  it('[S-18][S-42] a cancellation rejects a read the attempt waits on, and ends the invocation', async () => {
    const id = await send('Inbox/e/waits');
    await until('the read', () => reading.has(id));
    await admin(id, 'cancel');
    expect((await attach(id)).status).toBe(409);
    expect(await causes(id)).toEqual([{ kind: 'first' }]);
  });

  it("[S-41][S-42] the docs' poll counts each vote once, across a suspension", async () => {
    const id = await send('poll/lunch/collect', 3);
    await signal(id, 'vote', 'pizza');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await signal(id, 'vote', 'sushi');
    await signal(id, 'vote', 'pizza');
    expect((await attach(id)).body).toEqual([
      { choice: 'pizza', votes: 2 },
      { choice: 'sushi', votes: 1 },
    ]);
  });
});
