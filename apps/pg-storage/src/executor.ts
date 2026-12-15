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
 * Driver facade decoupling PostgresStorage from `pg` vs `@electric-sql/pglite`.
 *
 * Uses short-lived pooled transactions (`readTransaction` / `writeTransaction`) rather than
 * pinning a dedicated TCP connection per open `Harness`, allowing thousands of concurrent
 * sessions to share a modest PostgreSQL connection pool across multiple stateless replicas.
 */
export interface PgDriver {
  readonly reader: PgExecutor;
  /** Runs a multi-statement read under a single `REPEATABLE READ READ ONLY` snapshot. */
  readTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T>;
  /** Runs an atomic read-write transaction (`BEGIN` ... `COMMIT` / `ROLLBACK`). */
  writeTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T>;
  /** Optional per-driver cache of already-migrated schema names to avoid redundant checks on shared pools. */
  readonly migratedSchemas?: Set<string>;
  close(): Promise<void>;
}
