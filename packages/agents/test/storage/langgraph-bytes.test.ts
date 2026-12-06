import { emptyCheckpoint } from '@langchain/langgraph-checkpoint';
import { describe, expect, it } from 'vitest';
import { asDatabase, open } from '@restatedev/sessions/internal';
import { memoryStore } from '@restatedev/sessions/test/support';
import { SqlCheckpointSaver } from '@restatedev/agents/langgraph';

describe('SqlCheckpointSaver binary writes', () => {
  it('reads back a pending write holding non-UTF-8 bytes intact', async () => {
    const db = await open(`langgraph-bytes-${process.pid}`, memoryStore());
    try {
      const saver = new SqlCheckpointSaver(asDatabase(db));
      const config = await saver.put({ configurable: { thread_id: 'main' } }, emptyCheckpoint(), {
        source: 'input',
        step: 0,
        parents: {},
      });
      const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
      await saver.putWrites(config, [['bin', bytes]], 'task-1');

      const tuple = await saver.getTuple(config);
      expect(tuple?.pendingWrites).toEqual([['task-1', 'bin', bytes]]);
    } finally {
      await db.close();
    }
  });
});
