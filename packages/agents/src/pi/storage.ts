// pi-durable storage in the key's database: `SqlKvDatabase` is chord's
// `SqliteDatabase` facade over a database session (`ctx.db`). The session runs
// operations one at a time, as the facade requires, and a statement outside a
// transaction is its own transaction.
//
// Each pi commit is one session transaction, one commit to Restate. A retry
// finds exactly the commits that completed, and pi resumes from them.
//
// pi-durable's tables and indexes are prefixed `restate_pi_`, apart from yours.
// The integration's own table, `restate_withpi_writer`, holds one row: the
// invocation that last wrote pi's storage after `abortLeft` checked it
// (left.ts), in the same database. It is written in the first transaction of
// pi on that database that writes after the check, as part of it. pi writes
// only in transactions, its migrations included: each open of its storage runs
// them in one, which always runs statements, though on tables that are there
// it changes nothing. So the row rides a commit pi makes anyway, unless the
// attempt has written nothing since its check and opens pi's storage again
// (another closure, a `messages()`): that open's migrations then commit the
// row, a commit the attempt would not make otherwise. An attempt whose check
// finds it recorded already records nothing, so a retry adds no commit.
import type { DatabaseWriter, Database } from '@restatedev/sessions';
import {
  SqliteStorage,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from '@earendil-works/pi-durable/storage/sqlite';

const PREFIX = 'restate_pi_';

/** The table of the invocation that last wrote pi's storage after `abortLeft` checked it: one row. */
const WRITER = 'restate_withpi_writer';

/** The invocation each attempt's database records as pi's writer, by the database object, and whether it has. */
const writers = new WeakMap<Database, { invocation: string; recorded: boolean }>();

/**
 * From now on, pi's next commit on `db` that writes also records `invocation` as the writer, once. `abortLeft` calls
 * it once it has aborted the runs it found: every run live after that is the invocation's own.
 */
export function recordWriter(db: Database, invocation: string): void {
  if (!writers.has(db)) writers.set(db, { invocation, recorded: false });
}

/** The invocation that last wrote pi's storage on `db` after checking it, if one did. */
export async function lastWriter(db: Database): Promise<string | undefined> {
  const table = await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [WRITER]);
  if (table === undefined) return undefined;
  return (await db.get<{ invocation: string }>(`SELECT invocation FROM ${WRITER}`))?.invocation;
}

class Executor implements SqliteExecutor {
  readonly db: DatabaseWriter;
  /** Whether a statement that may write ran through this executor. */
  wrote = false;
  constructor(db: DatabaseWriter) {
    this.db = db;
  }
  async exec(sql: string) {
    this.wrote = true;
    await this.db.execute(sql);
  }
  async run(sql: string, ...params: SqliteValue[]) {
    this.wrote = true;
    await this.db.execute(sql, params);
  }
  /** `run`, resolving with SQLite's `changes()`, read next on the same connection. */
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.wrote = true;
    await this.db.execute(sql, params);
    return (await this.db.get<{ n: number }>('SELECT changes() AS n'))!.n;
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.get<T>(sql, params);
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.query<T>(sql, params);
  }
}

/** chord's `SqliteDatabase` facade over the session `db`: each pi transaction is a session transaction. */
export class SqlKvDatabase extends Executor implements SqliteDatabase {
  readonly #session: Database;

  constructor(db: Database) {
    super(db);
    this.#session = db;
  }

  /**
   * Commits when the callback resolves; rolls back, and rejects with its error, when it rejects. A transaction that
   * wrote also records the writer, if `recordWriter` asked for it and it is not recorded yet.
   */
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    const writer = writers.get(this.#session);
    const record = writer !== undefined && !writer.recorded;
    let wrote = false;
    const result = await this.#session.transaction(async (tx) => {
      const executor = new Executor(tx);
      const value = await callback(executor);
      wrote = executor.wrote;
      if (record && wrote) {
        await tx.execute(
          `CREATE TABLE IF NOT EXISTS ${WRITER} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), invocation TEXT NOT NULL)`,
        );
        await tx.execute(
          `INSERT INTO ${WRITER} (singleton, invocation) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET invocation = excluded.invocation`,
          [writer.invocation],
        );
      }
      return value;
    });
    if (record && wrote) writer.recorded = true;
    return result;
  }

  /** Runs the statement and its count together: a statement between them would change what `changes()` counts. */
  override runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.transaction((tx) => (tx as Executor).runCounted(sql, ...params));
  }

  /** The session is the caller's to end, after the calls made before. */
  async close() {}
}

/** Opens pi-durable storage on the session `db`. */
export function openSqlKvStorage(db: Database): Promise<SqliteStorage> {
  return SqliteStorage.open(new SqlKvDatabase(db), { prefix: PREFIX });
}
