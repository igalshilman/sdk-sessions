// The pending writes of checkpointer.ts held for one transaction: a task's
// writes are stored apart from another's that fail, as LangGraph's
// MemorySaver stores each `putWrites` on its own. `pnpm --filter @restatedev/agents test langgraph`.
import { Annotation, START, StateGraph } from '@langchain/langgraph';
import { JsonPlusSerializer, type SerializerProtocol } from '@langchain/langgraph-checkpoint';
import { asDatabase, open } from '@restatedev/sessions/internal';
import { describe, expect, it, onTestFinished } from 'vitest';
import { memoryStore } from '@restatedev/sessions/test/support';
import { SqlCheckpointSaver } from '@restatedev/agents/langgraph';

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
});
