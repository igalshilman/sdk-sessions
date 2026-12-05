// Commits at their edges, on the VM against a real Restate server: an attempt
// that ends while its commit's atomic group is in flight, applied or not; a
// database from `database(ctx.db, name)` through checkpoints and garbage
// collection; and a commit larger than an atomic group's budget, with a send.
//
// The attempt's end is the one a SIGTERM makes (`goAway`), at the VM's
// boundary, as `faults.ts` aborts the process there for `crash.ts`: before the
// commit's output is written (Restate never gets the group), or as its answer
// comes in (Restate applied it, the attempt never reads that it did). `crash.ts`
// kills the process at those points, so its handlers never see the end;
// here the process lives, and the function sees it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { database, goAway, Vm } from '@restatedev/sessions/internal';
import { attach, call, callees, invocationOf, outcomes, query, send, serve, skip } from './restate.ts';

/** Where the next attempt ends: `before` its next output is written, or as the input `after` that output comes in. */
let armed: 'before' | 'after' | 'awaiting' | undefined;
/** What each key's commit failed with, on attempt 1. */
const failed = new Map<string, string>();
/** The keys whose attempt 2 found attempt 1's commit. */
const found = new Set<string>();

// The addon's own methods, called with the attempt's VM as `this` (as `faults.ts` wraps them).
const prototype = (Vm as unknown as { prototype: Vm }).prototype;
const takeOutput = Object.getOwnPropertyDescriptor(prototype, 'takeOutput')!.value as (this: Vm) => Buffer;
const notifyInput = Object.getOwnPropertyDescriptor(prototype, 'notifyInput')!.value as (
  this: Vm,
  chunk: Uint8Array,
) => void;

function wrapVm(): void {
  prototype.takeOutput = function (this: Vm) {
    const output = takeOutput.call(this);
    if (output.length === 0) return output;
    if (armed === 'before') {
      // The group is dropped with the process's going away: Restate never gets it.
      armed = undefined;
      queueMicrotask(() => goAway());
      return Buffer.alloc(0);
    }
    if (armed === 'after') armed = 'awaiting';
    return output;
  };
  prototype.notifyInput = function (this: Vm, chunk: Uint8Array) {
    if (armed === 'awaiting' && this.isReadyToExecute()) {
      // The group's answer: Restate applied it, and the attempt ends before it reads so.
      armed = undefined;
      goAway();
      return;
    }
    notifyInput.call(this, chunk);
  };
}

function unwrapVm(): void {
  prototype.takeOutput = takeOutput;
  prototype.notifyInput = notifyInput;
}

const commits = restate.sessionObject({
  name: 'Commits',
  schema: ['CREATE TABLE rows (id TEXT PRIMARY KEY)', 'CREATE TABLE t (b BLOB)'],
  handlers: {
    /**
     * A row and a send in one transaction, once per invocation (a retry finds
     * the row first); on attempt 1 the attempt ends where `edge` says, while
     * the commit is in flight. Answers how many rows there are.
     */
    edge: async (ctx: restate.SessionContext, edge: 'before' | 'after') => {
      try {
        await ctx.db.transaction(async (tx) => {
          if (await tx.get('SELECT 1 FROM rows WHERE id = ?', [ctx.request.id])) {
            found.add(ctx.key);
            return;
          }
          await tx.execute('INSERT INTO rows (id) VALUES (?)', [ctx.request.id]);
          tx.send({ service: 'CommitsMailer', key: ctx.key, handler: 'notify', input: ctx.request.id });
          // The body's writes are in the session: the next output is the commit's group.
          if (ctx.request.attempt === 1) armed = edge;
        });
      } catch (error) {
        failed.set(ctx.key, (error as Error).name);
        throw error;
      }
      const [[count]] = (await ctx.db.values('SELECT count(*) FROM rows')) as [[number]];
      return count;
    },
    /** `n` commits of 3000 random bytes each into the database `side`, and a row of the object's own. */
    fill: async (ctx: restate.SessionContext, n: number) => {
      const side = database(ctx.db, 'side');
      await side.execute('CREATE TABLE IF NOT EXISTS t (b BLOB)');
      for (let i = 0; i < n; i++) await side.execute('INSERT INTO t VALUES (randomblob(3000))');
      await ctx.db.execute("INSERT INTO t VALUES ('own')");
    },
    /** The rows of `side` and of the object's own `t`, and that every row of `side` reads back whole. */
    counts: async (ctx: restate.SessionContext) => {
      const side = database(ctx.db, 'side');
      const [[sideRows, whole]] = (await side.values('SELECT count(*), sum(length(b) = 3000) FROM t')) as [
        [number, number],
      ];
      const own = await ctx.db.values('SELECT b FROM t');
      return { sideRows, whole, own };
    },
    /** One transaction of `mib` rows of 1 MiB of random bytes, with a send. */
    big: async (ctx: restate.SessionContext, mib: number) => {
      await ctx.db.transaction(async (tx) => {
        for (let i = 0; i < mib; i++) await tx.execute('INSERT INTO t VALUES (randomblob(1048576))');
        tx.send({ service: 'CommitsMailer', key: ctx.key, handler: 'notify', input: 'big' });
      });
      const [[rows, bytes]] = (await ctx.db.values('SELECT count(*), sum(length(b)) FROM t')) as [[number, number]];
      return { rows, bytes };
    },
  },
});

const mailer = restate.object({
  name: 'CommitsMailer',
  handlers: { notify: async (_ctx: restate.ObjectContext, what: string) => what },
});

/** The object's state keys of `key`, with their sizes. */
const stateOf = (key: string) =>
  query<{ key: string; size: number }>(
    `SELECT key, octet_length(value) AS size FROM state WHERE service_name = 'Commits' AND service_key = '${key}'`,
  );

describe.skipIf(skip)('commits at their edges, on the VM, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    wrapVm();
    ({ close } = await serve([commits, mailer]));
  });
  afterAll(async () => {
    unwrapVm();
    await close?.();
  });

  for (const edge of ['before', 'after'] as const) {
    it(`[S-12][S-31] an attempt that ends with its commit in flight, ${edge === 'before' ? 'not applied' : 'applied'}: the function sees AttemptShutDown, the next attempt finds the commit once, and its send is made once`, async () => {
      const key = `edge-${edge}`;
      const id = await send(`Commits/${key}/edge`, edge);
      expect(await attach(id)).toMatchObject({ status: 200, body: 1 });
      expect(failed.get(key)).toBe('AttemptShutDown');
      // Not vacuous: the commit landed with attempt 1 exactly when Restate got it.
      expect(found.has(key)).toBe(edge === 'after');
      expect(await outcomes(id)).toEqual(['restarted', 'returned']);
      const sent = (await callees(id)).filter((c) => c.target === `CommitsMailer/${key}/notify`);
      expect(sent).toHaveLength(1);
    });
  }

  it('[S-7] a database from database(ctx.db, name) keeps its rows through checkpoints and garbage collection, under keys of its own', async () => {
    for (let round = 0; round < 2; round++) expect((await call('Commits/side/fill', 40)).status).toBe(200);
    expect((await call('Commits/side/counts')).body).toEqual({ sideRows: 80, whole: 80, own: [['own'], ['own']] });
    const keys = (await stateOf('side')).map((s) => s.key);
    const sides = keys.filter((k) => k.includes('/db/side/'));
    const own = keys.filter((k) => !k.includes('/db/'));
    // A tail key is `…/tail/<commit>-<id>/<part>`, a pack's `…/pack/l0/<pack>/<part>`.
    const tails = sides.flatMap((k) => /\/db\/side\/tail\/(\d+)-/.exec(k)?.slice(1) ?? []).map(Number);
    const packs = new Set(sides.flatMap((k) => /\/db\/side\/pack\/l0\/([^/]+)\//.exec(k)?.slice(1) ?? []));
    const manifests = sides.filter((k) => k.includes('/db/side/manifest/'));
    const seen = {
      // Checkpoints made packs.
      checkpointed: packs.size > 1,
      // Collection deleted what they cover: the tail of the first commits, and the first checkpoints' manifests.
      firstTailsCollected: Math.min(...tails) > 1 && tails.length < Math.max(...tails),
      manifestsCollected: manifests.length < packs.size,
      // The object's own database is under keys of its own, which the other's collection left.
      ownKept: own.length > 0,
      apart: keys.every((k) => k.includes('/db/side/') || !k.includes('/db/')),
    };
    // The keys beside the flags, to read on a failure.
    expect({ seen, keys }).toEqual({
      seen: { checkpointed: true, firstTailsCollected: true, manifestsCollected: true, ownKept: true, apart: true },
      keys,
    });
  });

  it('[S-31] a commit larger than an atomic group carries, with a send: all of it lands, and the send is made once', async () => {
    const answer = await call('Commits/big/big', 10);
    expect(answer).toMatchObject({ status: 200, body: { rows: 10, bytes: 10 << 20 } });
    const id = await invocationOf('Commits', 'big', 'big');
    expect(await outcomes(id)).toEqual(['returned']);
    const sent = (await callees(id)).filter((c) => c.target === 'CommitsMailer/big/notify');
    expect(sent).toHaveLength(1);
    // More than the 8 MiB an atomic group carries reached the object's state in that one commit.
    const stored = (await stateOf('big')).reduce((total, s) => total + s.size, 0);
    expect(stored).toBeGreaterThan(8 << 20);
  });
});
