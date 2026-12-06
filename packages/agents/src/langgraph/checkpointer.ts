import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  TASKS,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  maxChannelVersion,
  writesSortKey,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol,
} from '@langchain/langgraph-checkpoint';
import type { Database, DatabaseReader, SqlValue } from '@restatedev/sessions';

const CREATE_CHECKPOINTS = `CREATE TABLE IF NOT EXISTS langgraph_checkpoints (
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT, type TEXT, checkpoint BLOB, metadata BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id))`;

const CREATE_WRITES = `CREATE TABLE IF NOT EXISTS langgraph_writes (
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL, task_path TEXT NOT NULL DEFAULT '', idx INTEGER NOT NULL,
  channel TEXT NOT NULL, type TEXT, value BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx))`;

const SELECT_TUPLE = `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata,
  (SELECT json_group_array(json_object('task_id', pw.task_id, 'channel', pw.channel, 'type', pw.type,
    'value', CAST(pw.value AS TEXT), 'task_path', pw.task_path, 'idx', pw.idx))
   FROM langgraph_writes AS pw
   WHERE pw.thread_id = langgraph_checkpoints.thread_id
     AND pw.checkpoint_ns = langgraph_checkpoints.checkpoint_ns
     AND pw.checkpoint_id = langgraph_checkpoints.checkpoint_id) AS pending_writes
FROM langgraph_checkpoints`;

interface PendingWriteColumn {
  task_id: string;
  channel: string;
  type: string | null;
  value: string | null;
  task_path: string | null;
  idx: number | null;
}

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: Uint8Array;
  metadata: Uint8Array;
  pending_writes: string;
}

/** Sort pending writes in JS so order matches live execution regardless of SQL collation. */
const sortWrites = (columns: PendingWriteColumn[]) =>
  columns
    .map((column) => ({ key: writesSortKey(column.task_path ?? '', column.task_id, column.idx ?? 0), column }))
    .toSorted((a, b) => compareWritesSortKeys(a.key, b.key))
    .map(({ column }) => column);

/** LangGraph checkpointer backed by a session object's SQL database (`ctx.db`). */
export class SqlCheckpointSaver extends BaseCheckpointSaver {
  readonly #db: Database | DatabaseReader;
  #ready: Promise<void> | undefined;

  constructor(db: Database | DatabaseReader, serde?: SerializerProtocol) {
    super(serde);
    this.#db = db;
  }

  #writer(): Database {
    if (!('transaction' in this.#db)) throw new Error("SqlCheckpointSaver: a view's database reads only");
    return this.#db;
  }

  async #tablesExist(): Promise<boolean> {
    if (this.#ready) {
      await this.#ready;
      return true;
    }
    const row = await this.#db.get(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'langgraph_checkpoints'",
    );
    if (row !== undefined) this.#ready = Promise.resolve();
    return row !== undefined;
  }

  async #createTables(db: Database): Promise<void> {
    const row = await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'langgraph_checkpoints'");
    if (row !== undefined) return;
    await db.transaction(async (tx) => {
      await tx.execute(CREATE_CHECKPOINTS);
      await tx.execute(CREATE_WRITES);
    });
  }

  async #ensureTables(): Promise<Database> {
    const db = this.#writer();
    if (!this.#ready) {
      const ready = this.#createTables(db);
      this.#ready = ready;
      ready.catch(() => {
        if (this.#ready === ready) this.#ready = undefined;
      });
    }
    await this.#ready;
    return db;
  }

  async #toTuple(row: CheckpointRow, givenConfig?: RunnableConfig): Promise<CheckpointTuple> {
    const writes = sortWrites(JSON.parse(row.pending_writes) as PendingWriteColumn[]);
    const pendingWrites = await Promise.all(
      writes.map(async (w): Promise<CheckpointPendingWrite> => [
        w.task_id,
        w.channel,
        await this.serde.loadsTyped(w.type ?? 'json', w.value ?? ''),
      ]),
    );
    const checkpoint = (await this.serde.loadsTyped(row.type ?? 'json', row.checkpoint)) as Checkpoint;
    if (checkpoint.v < 4 && row.parent_checkpoint_id !== null) {
      const sendsRow = await this.#db.get<{ pending_sends: string }>(
        `SELECT json_group_array(json_object('type', ps.type, 'value', CAST(ps.value AS TEXT))) AS pending_sends
         FROM langgraph_writes AS ps
         WHERE ps.thread_id = ? AND ps.checkpoint_id = ? AND ps.channel = '${TASKS}'
         ORDER BY ps.idx`,
        [row.thread_id, row.parent_checkpoint_id],
      );
      const sends = JSON.parse(sendsRow?.pending_sends ?? '[]') as { type: string; value: string }[];
      checkpoint.channel_values ??= {};
      checkpoint.channel_values[TASKS] = await Promise.all(
        sends.map(({ type, value }) => this.serde.loadsTyped(type, value)),
      );
      const versions = Object.values(checkpoint.channel_versions);
      checkpoint.channel_versions[TASKS] =
        versions.length > 0 ? maxChannelVersion(...versions) : this.getNextVersion(undefined);
    }
    return {
      config: givenConfig ?? {
        configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.checkpoint_id },
      },
      checkpoint,
      metadata: (await this.serde.loadsTyped(row.type ?? 'json', row.metadata)) as CheckpointMetadata,
      parentConfig: row.parent_checkpoint_id
        ? {
            configurable: {
              thread_id: row.thread_id,
              checkpoint_ns: row.checkpoint_ns,
              checkpoint_id: row.parent_checkpoint_id,
            },
          }
        : undefined,
      pendingWrites,
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    if (!(await this.#tablesExist())) return undefined;
    const { thread_id, checkpoint_ns = '', checkpoint_id } = config.configurable ?? {};
    const args: SqlValue[] = [thread_id as string, checkpoint_ns as string];
    if (checkpoint_id) args.push(checkpoint_id as string);
    const row = await this.#db.get<CheckpointRow>(
      `${SELECT_TUPLE} WHERE thread_id = ? AND checkpoint_ns = ? ${checkpoint_id ? 'AND checkpoint_id = ?' : 'ORDER BY checkpoint_id DESC LIMIT 1'}`,
      args,
    );
    return row === undefined ? undefined : this.#toTuple(row, checkpoint_id ? config : undefined);
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    if (!(await this.#tablesExist())) return;
    const { limit, before, filter } = options ?? {};
    const { thread_id, checkpoint_ns, checkpoint_id } = config.configurable ?? {};
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (thread_id) {
      where.push('thread_id = ?');
      args.push(thread_id as string);
    }
    if (checkpoint_ns !== undefined && checkpoint_ns !== null) {
      where.push('checkpoint_ns = ?');
      args.push(checkpoint_ns as string);
    }
    if (checkpoint_id) {
      where.push('checkpoint_id = ?');
      args.push(checkpoint_id as string);
    }
    if (before?.configurable?.checkpoint_id !== undefined) {
      where.push('checkpoint_id < ?');
      args.push(before.configurable.checkpoint_id as string);
    }
    for (const [key, value] of Object.entries(filter ?? {})) {
      if (value === undefined) continue;
      where.push('jsonb(CAST(metadata AS TEXT))->? = ?');
      args.push(`$.${key}`, JSON.stringify(value));
    }
    let sql = SELECT_TUPLE;
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY checkpoint_id DESC';
    if (limit !== undefined) sql += ` LIMIT ${Number.parseInt(String(limit), 10)}`;
    for (const row of await this.#db.query<CheckpointRow>(sql, args)) yield await this.#toTuple(row);
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata): Promise<RunnableConfig> {
    if (!config.configurable) throw new Error('Empty configuration supplied.');
    const threadId = config.configurable.thread_id as string | undefined;
    const checkpointNs = (config.configurable.checkpoint_ns as string | undefined) ?? '';
    const parentId = (config.configurable.checkpoint_id as string | undefined) ?? null;
    if (!threadId) throw new Error('Missing "thread_id" field in passed "config.configurable".');
    const db = await this.#ensureTables();
    const [[type1, serializedCheckpoint], [type2, serializedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(copyCheckpoint(checkpoint)),
      this.serde.dumpsTyped(metadata),
    ]);
    if (type1 !== type2) throw new Error('Failed to serialize checkpoint and metadata to the same type.');
    await db.execute(
      `INSERT OR REPLACE INTO langgraph_checkpoints
       (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [threadId, checkpointNs, checkpoint.id, parentId, type1, serializedCheckpoint, serializedMetadata],
    );
    return { configurable: { thread_id: threadId, checkpoint_ns: checkpointNs, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    if (!config.configurable) throw new Error('Empty configuration supplied.');
    const threadId = config.configurable.thread_id as string | undefined;
    const checkpointNs = (config.configurable.checkpoint_ns as string | undefined) ?? '';
    const checkpointId = config.configurable.checkpoint_id as string | undefined;
    if (!threadId) throw new Error('Missing thread_id field in config.configurable.');
    if (!checkpointId) throw new Error('Missing checkpoint_id field in config.configurable.');
    const db = await this.#ensureTables();
    const conflict = writes.every(([channel]) => channel in WRITES_IDX_MAP) ? 'OR REPLACE' : 'OR IGNORE';
    const rows = await Promise.all(
      writes.map(async ([channel, value], idx): Promise<SqlValue[]> => {
        const [type, serialized] = await this.serde.dumpsTyped(value);
        return [
          threadId,
          checkpointNs,
          checkpointId,
          taskId,
          taskPath ?? '',
          WRITES_IDX_MAP[channel] ?? idx,
          channel,
          type,
          serialized,
        ];
      }),
    );
    await db.transaction(async (tx) => {
      for (const row of rows) {
        await tx.execute(
          `INSERT ${conflict} INTO langgraph_writes
           (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row,
        );
      }
    });
  }

  async deleteThread(threadId: string): Promise<void> {
    const db = this.#writer();
    if (!(await this.#tablesExist())) return;
    await db.transaction(async (tx) => {
      await tx.execute('DELETE FROM langgraph_checkpoints WHERE thread_id = ?', [threadId]);
      await tx.execute('DELETE FROM langgraph_writes WHERE thread_id = ?', [threadId]);
    });
  }
}
