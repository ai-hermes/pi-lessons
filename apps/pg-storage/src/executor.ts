export interface PgQueryResult<R = Record<string, unknown>> {
  readonly rows: readonly R[];
}

/** Minimal query execution surface shared by pools, connections, and transactions. */
export interface PgExecutor {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>>;
}

/**
 * Dedicated PostgreSQL session connection used by a single writer.
 * Holds the session-level advisory lock for the lifetime of an open writable storage.
 */
export interface PgWriterConnection extends PgExecutor {
  transaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T>;
  release(destroy?: boolean): Promise<void>;
}

/** Driver facade decoupling PostgresStorage from `pg` vs `@electric-sql/pglite`. */
export interface PgDriver {
  readonly reader: PgExecutor;
  /** Runs a multi-statement read under a single repeatable-read read-only snapshot. */
  readTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T>;
  /** Acquires a dedicated connection for the single-writer advisory lock and commits. */
  acquireWriter(): Promise<PgWriterConnection>;
  close(): Promise<void>;
}
