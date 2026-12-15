import type { Pool, PoolClient, PoolConfig } from "pg";
import type { PgDriver, PgExecutor, PgQueryResult } from "../executor";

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

function isFatalConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: string }).code;
  return (
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03" ||
    code === "08006" ||
    code === "08003"
  );
}

/** Wraps an existing `pg.Pool` into a connection-pooled `PgDriver`. */
export function fromPgPool(pool: Pool, options: NodePgDriverOptions = {}): PgDriver {
  const ownsPool = options.ownsPool ?? false;
  const migratedSchemas = new Set<string>();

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
    migratedSchemas,
    async readTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let destroy = false;
      try {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const result = await fn(wrapClient(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        destroy = isFatalConnectionError(error);
        try {
          await client.query("ROLLBACK");
        } catch {
          destroy = true;
        }
        throw error;
      } finally {
        client.release(destroy);
      }
    },
    async writeTransaction<T>(fn: (tx: PgExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let destroy = false;
      try {
        await client.query("BEGIN");
        const result = await fn(wrapClient(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        destroy = isFatalConnectionError(error);
        try {
          await client.query("ROLLBACK");
        } catch {
          destroy = true;
        }
        throw error;
      } finally {
        client.release(destroy);
      }
    },
    async close(): Promise<void> {
      if (ownsPool) {
        await pool.end();
      }
    },
  };
}

/** Creates a `pg.Pool` from a connection string or config. */
export async function createPgPool(
  connectionStringOrConfig: string | PoolConfig,
): Promise<Pool> {
  const { Pool } = await import("pg");
  const config: PoolConfig =
    typeof connectionStringOrConfig === "string"
      ? { connectionString: connectionStringOrConfig }
      : connectionStringOrConfig;
  const pool = new Pool(config);
  // Prevent unhandled pool error events from crashing the process when an idle client disconnects.
  pool.on("error", () => {});
  return pool;
}

/** Creates an owned `pg.Pool` from a connection string or config and wraps it as a `PgDriver`. */
export async function createNodePgDriver(
  connectionStringOrConfig: string | PoolConfig,
): Promise<PgDriver> {
  const pool = await createPgPool(connectionStringOrConfig);
  return fromPgPool(pool, { ownsPool: true });
}
