import type { Pool, PoolClient, PoolConfig } from "pg";
import type { PgDriver, PgExecutor, PgQueryResult, PgWriterConnection } from "../executor";

export interface NodePgDriverOptions {
  /** Whether `close()` should also end the underlying pg.Pool. Defaults to `false` for caller-supplied pools. */
  readonly ownsPool?: boolean;
}

function wrapClient(client: PoolClient): PgExecutor {
  return {
    async query<R = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<R>> {
      const res = await client.query(sql, params as unknown[] | undefined);
      return { rows: res.rows as R[] };
    },
  };
}

/** Wraps an existing `pg.Pool` into a `PgDriver`. */
export function fromPgPool(pool: Pool, options: NodePgDriverOptions = {}): PgDriver {
  const ownsPool = options.ownsPool ?? false;

  const reader: PgExecutor = {
    async query<R = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<R>> {
      const res = await pool.query(sql, params as unknown[] | undefined);
      return { rows: res.rows as R[] };
    },
  };

  return {
    reader,
    async readTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let failed = false;
      try {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const result = await fn(wrapClient(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        failed = true;
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback failure when connection is already broken.
        }
        throw error;
      } finally {
        client.release(failed);
      }
    },
    async acquireWriter(): Promise<PgWriterConnection> {
      const client = await pool.connect();
      let brokenError: Error | undefined;
      let released = false;

      const onError = (err: Error) => {
        brokenError = err;
      };
      client.on("error", onError);

      const assertHealthy = () => {
        if (released) throw new Error("PostgreSQL writer connection is released");
        if (brokenError !== undefined) throw brokenError;
      };

      const exec: PgExecutor = {
        async query<R = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<PgQueryResult<R>> {
          assertHealthy();
          try {
            const res = await client.query(sql, params as unknown[] | undefined);
            return { rows: res.rows as R[] };
          } catch (err) {
            if (err instanceof Error) {
              // Mark connection broken if terminated/closed by server
              const code = (err as { code?: string }).code;
              if (code === "57P01" || code === "57P02" || code === "57P03" || code === "08006" || code === "08003") {
                brokenError = err;
              }
            }
            throw err;
          }
        },
      };

      return {
        query: exec.query,
        async transaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
          assertHealthy();
          await exec.query("BEGIN");
          try {
            const result = await fn(exec);
            await exec.query("COMMIT");
            return result;
          } catch (error) {
            try {
              await client.query("ROLLBACK");
            } catch {
              // Ignore rollback failure on dead connection.
            }
            throw error;
          }
        },
        async release(destroy?: boolean): Promise<void> {
          if (released) return;
          released = true;
          client.removeListener("error", onError);
          client.release(destroy || brokenError !== undefined);
        },
      };
    },
    async close(): Promise<void> {
      if (ownsPool) {
        await pool.end();
      }
    },
  };
}

/** Creates an owned `pg.Pool` from a connection string or config and wraps it as a `PgDriver`. */
export async function createNodePgDriver(
  connectionStringOrConfig: string | PoolConfig,
): Promise<PgDriver> {
  const { Pool } = await import("pg");
  const config: PoolConfig =
    typeof connectionStringOrConfig === "string"
      ? { connectionString: connectionStringOrConfig }
      : connectionStringOrConfig;
  const pool = new Pool(config);
  // Prevent unhandled pool error events from crashing the process when an idle client disconnects.
  pool.on("error", () => {});
  return fromPgPool(pool, { ownsPool: true });
}
