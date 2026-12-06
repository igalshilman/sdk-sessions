// pi-durable's storage conformance suite and facade checks on @restatedev/agents/pi.
import { registerStorageConformance } from '@earendil-works/pi-durable/testing';
import { asDatabase, open } from '@restatedev/sessions/internal';
import { describe, expect, it } from 'vitest';
import { memoryStore } from '@restatedev/sessions/test/support';
import { openStorage, SqlDatabase } from '@restatedev/agents/pi';

let n = 0;

async function withDb<T>(
  name: string,
  store: ReturnType<typeof memoryStore>,
  fn: (db: Awaited<ReturnType<typeof open>>) => Promise<T>,
) {
  const db = await open(`${name}-${process.pid}-${n++}`, store);
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

describe('SqlDatabase', () => {
  it('runCounted resolves with the rows a statement changed, in a transaction and outside one', () =>
    withDb('counted', memoryStore(), async (db) => {
      const facade = new SqlDatabase(asDatabase(db));
      await facade.exec('CREATE TABLE t (n INTEGER)');
      expect(await facade.runCounted('INSERT INTO t VALUES (?), (?), (?)', 1, 2, 3)).toBe(3);
      expect(await facade.runCounted('UPDATE t SET n = n + 10 WHERE n > ?', 1)).toBe(2);
      expect(await facade.runCounted('DELETE FROM t WHERE n > ?', 100)).toBe(0);
      expect(
        await facade.transaction(async (tx) => [
          await tx.runCounted('DELETE FROM t WHERE n = ?', 1),
          await tx.runCounted('UPDATE t SET n = 0'),
        ]),
      ).toEqual([1, 2]);
      expect(await facade.all('SELECT n FROM t')).toEqual([{ n: 0 }, { n: 0 }]);
    }));

  it('rolls back a transaction whose callback rejects, and persists across a second open', async () => {
    const store = memoryStore();
    await withDb('persist', store, async (first) => {
      const facade = new SqlDatabase(asDatabase(first));
      await facade.exec('CREATE TABLE t (n INTEGER)');
      await facade.run('INSERT INTO t VALUES (?)', 1);
      await expect(
        facade.transaction(async (tx) => {
          await tx.run('INSERT INTO t VALUES (?)', 2);
          throw new Error('abort tx');
        }),
      ).rejects.toThrow('abort tx');
      expect(await facade.all('SELECT n FROM t')).toEqual([{ n: 1 }]);
      await facade.close();
      await first.save();
    });
    await withDb('persist', store, async (second) => {
      expect(await new SqlDatabase(asDatabase(second)).all('SELECT n FROM t')).toEqual([{ n: 1 }]);
    });
  });
});

registerStorageConformance({ describe, expect, it }, '@restatedev/sessions', (use) =>
  withDb('conformance', memoryStore(), async (db) => use(await openStorage(asDatabase(db)))),
);
