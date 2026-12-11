import type { PoolConfig } from "pg";
import { createNodePgDriver, fromPgPool, type NodePgDriverOptions } from "./drivers/node-pg";
import { fromPGlite, type PGliteDriverOptions, type PGliteLike } from "./drivers/pglite";
import { PostgresStorage, type PostgresStorageOptions } from "./storage";

export {
  PostgresStorageClosedError,
  PostgresStorageLocked,
  PostgresStorageReadOnlyError,
} from "./errors";
export type { PgDriver, PgExecutor, PgQueryResult, PgWriterConnection } from "./executor";
export {
  applyPgMigrations,
  DEFAULT_MIGRATIONS_DIR,
  loadPgMigrations,
  type ApplyPgMigrationsOptions,
  type PgMigration,
} from "./migrations";
export { createPgSchema, quoteIdent, type PgSchema, type PgSchemaOptions, type PgTableKey } from "./schema";
export { PostgresStorage, type PostgresStorageOptions } from "./storage";
export { createNodePgDriver, fromPgPool, type NodePgDriverOptions };
export { fromPGlite, type PGliteDriverOptions, type PGliteLike };

/**
 * Convenience helper to open a `PostgresStorage` backed by a `node-postgres` (`pg`) pool.
 * The pool is owned by the returned storage and ended when `storage.close()` is called.
 */
export async function openPostgresStorage(
  connectionStringOrConfig: string | PoolConfig,
  options?: PostgresStorageOptions,
): Promise<PostgresStorage> {
  const driver = await createNodePgDriver(connectionStringOrConfig);
  return PostgresStorage.open(driver, options);
}

/**
 * Convenience helper to open a `PostgresStorage` backed by an in-process PGlite instance.
 */
export async function openPGliteStorage(
  db: PGliteLike,
  options?: PostgresStorageOptions & PGliteDriverOptions,
): Promise<PostgresStorage> {
  const driver = fromPGlite(db, { ownsDb: options?.ownsDb });
  return PostgresStorage.open(driver, options);
}
