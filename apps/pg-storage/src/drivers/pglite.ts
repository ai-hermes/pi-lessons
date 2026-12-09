import type { PgDriver, PgExecutor, PgQueryResult, PgWriterConnection } from "../executor";

/** Structural subset of `@electric-sql/pglite`'s PGlite class so pglite remains an optional peer dependency. */
export interface PGliteLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}

export interface PGliteDriverOptions {
  /** Whether `close()` should also close the PGlite instance. Defaults to `false`. */
  readonly ownsDb?: boolean;
}

/**
 * Wraps a PGlite instance into a `PgDriver`.
 * Because PGlite uses a single WASM PostgreSQL connection, all operations are serialized
 * through an internal async mutex so transactions never interleave with concurrent reads.
 */
export function fromPGlite(
  db: PGliteLike,
  options: PGliteDriverOptions = {},
): PgDriver {
  const ownsDb = options.ownsDb ?? false;
  let queue: Promise<void> = Promise.resolve();

  const serialize = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = queue;
    let release!: () => void;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const rawExec: PgExecutor = {
    async query<R = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<R>> {
      const res = await db.query<R>(sql, params ? [...params] : undefined);
      return { rows: res.rows };
    },
  };

  const reader: PgExecutor = {
    query<R = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<R>> {
      return serialize(() => rawExec.query<R>(sql, params));
    },
  };

  return {
    reader,
    readTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
      return serialize(async () => {
        await rawExec.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const result = await fn(rawExec);
          await rawExec.query("COMMIT");
          return result;
        } catch (error) {
          try {
            await rawExec.query("ROLLBACK");
          } catch {
            // ignore
          }
          throw error;
        }
      });
    },
    async acquireWriter(): Promise<PgWriterConnection> {
      return {
        query: reader.query,
        transaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
          return serialize(async () => {
            await rawExec.query("BEGIN");
            try {
              const result = await fn(rawExec);
              await rawExec.query("COMMIT");
              return result;
            } catch (error) {
              try {
                await rawExec.query("ROLLBACK");
              } catch {
                // ignore
              }
              throw error;
            }
          });
        },
        async release(): Promise<void> {
          // Single-connection PGlite has nothing separate to release.
        },
      };
    },
    async close(): Promise<void> {
      if (ownsDb) {
        await serialize(() => db.close());
      }
    },
  };
}
