// pi-durable storage in the key's database: `SqlKvDatabase` is chord's
// `SqliteDatabase` facade over a database session (`ctx.db`). The session runs
// operations one at a time, as the facade requires, and a statement outside a
// transaction is its own transaction.
//
// Each pi commit is one session transaction, one commit to Restate. A retry
// finds exactly the commits that completed, and pi resumes from them.
//
// pi-durable's tables and indexes are prefixed `restate_pi_`, apart from yours.
import type { DatabaseWriter, Database } from '@restatedev/sessions';
import {
  SqliteStorage,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from '@earendil-works/pi-durable/storage/sqlite';

const PREFIX = 'restate_pi_';

class Executor implements SqliteExecutor {
  readonly db: DatabaseWriter;
  constructor(db: DatabaseWriter) {
    this.db = db;
  }
  async exec(sql: string) {
    await this.db.execute(sql);
  }
  async run(sql: string, ...params: SqliteValue[]) {
    await this.db.execute(sql, params);
  }
  /** `run`, resolving with SQLite's `changes()`, read next on the same connection. */
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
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

  /** Commits when the callback resolves; rolls back, and rejects with its error, when it rejects. */
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.#session.transaction((tx) => callback(new Executor(tx)));
  }

  /** Runs the statement and its count together: a statement between them would change what `changes()` counts. */
  override runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.#session.transaction((tx) => new Executor(tx).runCounted(sql, ...params));
  }

  /** The session is the caller's to end, after the calls made before. */
  async close() {}
}

/** Opens pi-durable storage on the session `db`. */
export function openSqlKvStorage(db: Database): Promise<SqliteStorage> {
  return SqliteStorage.open(new SqlKvDatabase(db), { prefix: PREFIX });
}
