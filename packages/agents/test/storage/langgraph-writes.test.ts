// The pending writes of checkpointer.ts held for one transaction: a task's
// writes are stored apart from another's that fail, as LangGraph's
// MemorySaver stores each `putWrites` on its own. `pnpm --filter @restatedev/agents test langgraph`.
import { Annotation, START, StateGraph } from '@langchain/langgraph';
import { JsonPlusSerializer, type SerializerProtocol } from '@langchain/langgraph-checkpoint';
import { asDatabase, AttemptShutDown, open } from '@restatedev/sessions/internal';
import { describe, expect, it, onTestFinished } from 'vitest';
import { memoryStore } from '@restatedev/sessions/test/support';
import * as restate from '@restatedev/sessions';
import { SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { objectOf } from '../attempt.ts';

const bank = restate.sessionObject({ name: 'langgraph_writes', handlers: {} });

let n = 0;
const database = async () => {
  const connection = await open(`langgraph-writes-${process.pid}-${n++}`, memoryStore());
  onTestFinished(() => connection.close());
  return asDatabase(connection);
};

/** A value the serializer refuses, `times` times. */
const REFUSED = 'refused';
function refusing(times: number): SerializerProtocol {
  const base = new JsonPlusSerializer();
  let left = times;
  return {
    dumpsTyped: async (value: unknown) => {
      if (value === REFUSED && left-- > 0) throw new Error('cannot serialize this value');
      return base.dumpsTyped(value);
    },
    loadsTyped: (type: string, value: Uint8Array | string) => base.loadsTyped(type, value),
  };
}

const State = Annotation.Root({ a: Annotation<string>(), b: Annotation<string>() });
const thread = { configurable: { thread_id: 't' }, durability: 'sync' as const };

describe('pending writes', () => {
  it("[T-23] of two tasks of one step, one refused by the serializer: the other's are stored, and it does not run again on the retry", async () => {
    const db = await database();
    const runs = { a: 0, b: 0 };
    const graphOn = (saver: SqlCheckpointSaver) =>
      new StateGraph(State)
        .addNode('taskA', async () => {
          runs.a++;
          return { a: 'done' };
        })
        .addNode('taskB', async () => {
          runs.b++;
          return { b: REFUSED };
        })
        .addEdge(START, 'taskA')
        .addEdge(START, 'taskB')
        .compile({ checkpointer: saver });
    await expect(graphOn(new SqlCheckpointSaver(db, { serde: refusing(1) })).invoke({}, thread)).rejects.toThrow(
      'cannot serialize this value',
    );
    const stored = await db.values(`SELECT task_id, channel FROM restate_langgraph_writes`);
    expect(stored.map((row) => row[1])).toContain('a');
    const retried = await graphOn(new SqlCheckpointSaver(db, { serde: refusing(0) })).invoke(null, thread);
    expect(retried).toEqual({ a: 'done', b: REFUSED });
    // The task whose writes were stored is not run again.
    expect(runs.a).toBe(1);
  });

  it('[T-23] held for a checkpoint whose own serializing fails: they are stored on their own', async () => {
    const db = await database();
    const saver = new SqlCheckpointSaver(db, { serde: refusing(1) });
    const parent = { configurable: { thread_id: 't', checkpoint_ns: '', checkpoint_id: 'c1' } };
    const written = saver.putWrites(parent, [['a', 'done']], 'task-a');
    const put = saver.put(
      { configurable: { thread_id: 't', checkpoint_ns: '' } },
      { v: 4, id: 'c2', ts: '', channel_values: { b: REFUSED }, channel_versions: { b: 1 }, versions_seen: {} },
      { source: 'loop', step: 1, parents: {} },
      { b: 1 },
    );
    await expect(put).rejects.toThrow('cannot serialize this value');
    await expect(written).resolves.toBeUndefined();
    expect(await db.values(`SELECT task_id, channel FROM restate_langgraph_writes`)).toEqual([['task-a', 'a']]);
  });

  it("[T-23] held for a put whose transaction fails on the checkpoint's own row: they are stored on their own", async () => {
    const db = await database();
    const saver = new SqlCheckpointSaver(db);
    await saver.getTuple({ configurable: { thread_id: 't' } });
    // An SQL error of the checkpoint's own row, in the put's transaction.
    await db.execute(
      "CREATE TRIGGER refuse BEFORE INSERT ON restate_langgraph_checkpoints BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    const parent = { configurable: { thread_id: 't', checkpoint_ns: '', checkpoint_id: 'c1' } };
    const written = saver.putWrites(parent, [['a', 'done']], 'task-a');
    const put = saver.put(
      { configurable: { thread_id: 't', checkpoint_ns: '' } },
      { v: 4, id: 'c2', ts: '', channel_values: { a: 'done' }, channel_versions: { a: 1 }, versions_seen: {} },
      { source: 'loop', step: 1, parents: {} },
      { a: 1 },
    );
    await expect(put).rejects.toThrow('refused');
    await expect(written).resolves.toBeUndefined();
    expect(await db.values('SELECT task_id, channel FROM restate_langgraph_writes')).toEqual([['task-a', 'a']]);
    expect(await db.values('SELECT COUNT(*) FROM restate_langgraph_checkpoints')).toEqual([[0]]);
  });

  it('[T-23][A-38] held for a put whose transaction takes an owed cancellation: no write follows it, and they fail with the CancelledError', async () => {
    const object = objectOf(bank, async () => undefined);
    const ready = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const run = object.run('inv1', async (ctx) => {
      const saver = new SqlCheckpointSaver(ctx.db);
      // The schema ensured, and nothing open: the cancellation is owed to the next database call.
      await saver.getTuple({ configurable: { thread_id: 't' } });
      ready.resolve();
      await cancelled.promise;
      const parent = { configurable: { thread_id: 't', checkpoint_ns: '', checkpoint_id: 'c1' } };
      const outcomes = await Promise.allSettled([
        saver.putWrites(parent, [['a', 'done']], 'task-a'),
        saver.put(
          { configurable: { thread_id: 't', checkpoint_ns: '' } },
          { v: 4, id: 'c2', ts: '', channel_values: { a: 'done' }, channel_versions: { a: 1 }, versions_seen: {} },
          { source: 'loop', step: 1, parents: {} },
          { a: 1 },
        ),
      ]);
      const rows = await ctx.db.values('SELECT COUNT(*) FROM restate_langgraph_writes');
      return { outcomes: outcomes.map((o) => (o.status === 'rejected' ? (o.reason as Error).name : o.status)), rows };
    });
    await ready.promise;
    run.cancel();
    cancelled.resolve();
    const { outcomes, rows } = await run.result;
    expect(outcomes).toEqual(['CancelledError', 'CancelledError']);
    expect(rows).toEqual([[0]]);
  });

  it('[T-23][A-38] held for a put whose transaction fails as the attempt ends: no write follows it, and they fail with AttemptShutDown', async () => {
    const db = await database();
    let transactions = 0;
    let ended = false;
    // The attempt's database, once the attempt has ended: its transactions fail with AttemptShutDown.
    const ending = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'transaction') {
          const member = Reflect.get(target, property, receiver) as unknown;
          // Methods bound to the database; a symbol's value (the schema's hook) as it is.
          return typeof member === 'function' && typeof property === 'string' ? member.bind(target) : member;
        }
        return (body: Parameters<typeof db.transaction>[0]) => {
          transactions++;
          return ended ? Promise.reject(new AttemptShutDown()) : target.transaction(body);
        };
      },
    });
    const saver = new SqlCheckpointSaver(ending);
    await saver.getTuple({ configurable: { thread_id: 't' } });
    ended = true;
    const before = transactions;
    const parent = { configurable: { thread_id: 't', checkpoint_ns: '', checkpoint_id: 'c1' } };
    const outcomes = await Promise.allSettled([
      saver.putWrites(parent, [['a', 'done']], 'task-a'),
      saver.put(
        { configurable: { thread_id: 't', checkpoint_ns: '' } },
        { v: 4, id: 'c2', ts: '', channel_values: { a: 'done' }, channel_versions: { a: 1 }, versions_seen: {} },
        { source: 'loop', step: 1, parents: {} },
        { a: 1 },
      ),
    ]);
    expect(outcomes.map((o) => o.status === 'rejected' && (o.reason as Error).name)).toEqual([
      'AttemptShutDown',
      'AttemptShutDown',
    ]);
    // The put's own transaction, and no other.
    expect(transactions - before).toBe(1);
  });
});
