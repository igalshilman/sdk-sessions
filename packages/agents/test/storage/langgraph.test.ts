// LangGraph's checkpointer validation suite on SqlCheckpointSaver, over a SQL
// database in memory. SqlCheckpointSaver is a port of LangChain's official
// SQLite saver (`@langchain/langgraph-checkpoint-sqlite`) to the async
// `Database` interface and is run under that name so the suite treats it as it
// treats that saver (skipping only the channel-delta test).
import { validate } from '@langchain/langgraph-checkpoint-validation';
import { describe, expect, it } from 'vitest';
import { asDatabase, open, type Connection } from '@restatedev/sessions/internal';
import { memoryStore } from '@restatedev/sessions/test/support';
import * as restate from '@restatedev/sessions';
import { messages, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { objectOf } from '../attempt.ts';

let n = 0;
const databases = new WeakMap<SqlCheckpointSaver, Connection>();
validate({
  checkpointerName: '@langchain/langgraph-checkpoint-sqlite',
  async createCheckpointer() {
    const db = await open(`langgraph-${process.pid}-${n++}`, memoryStore());
    const saver = new SqlCheckpointSaver(asDatabase(db));
    databases.set(saver, db);
    return saver;
  },
  async destroyCheckpointer(saver) {
    await databases.get(saver)?.close();
  },
});

describe('SqlCheckpointSaver in a view', () => {
  it('[T-6][T-25] creates nothing and reads as empty on a thread never written', async () => {
    const object = objectOf(restate.sessionObject({ name: 'empty_view', handlers: {} }), async () => undefined);
    expect(await object.read((ctx) => messages(ctx.db))).toEqual([]);
    const tables = await object.read((ctx) =>
      ctx.db.values("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'langgraph_%'"),
    );
    expect(tables).toEqual([]);
  });
});
