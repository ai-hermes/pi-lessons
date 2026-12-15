import type { Pool, PoolConfig } from "pg";
import {
  createNodePgDriver,
  createPgPool,
  fromPgPool,
  type NodePgDriverOptions,
} from "./drivers/node-pg";
import { fromPGlite, type PGliteDriverOptions, type PGliteLike } from "./drivers/pglite";
import type { PgDriver } from "./executor";
import {
  DEFAULT_HARNESS_ID,
  DEFAULT_LEASE_DURATION_MS,
  PostgresStorage,
  type PostgresStorageOptions,
} from "./storage";

export {
  PostgresStorageClosedError,
  PostgresStorageLeaseLostError,
  PostgresStorageLocked,
  PostgresStorageReadOnlyError,
} from "./errors";
export type { PgDriver, PgExecutor, PgQueryResult } from "./executor";
export {
  applyPgMigrations,
  DEFAULT_MIGRATIONS_DIR,
  loadPgMigrations,
  type ApplyPgMigrationsOptions,
  type PgMigration,
} from "./migrations";
export { createPgSchema, quoteIdent, type PgSchema, type PgSchemaOptions, type PgTableKey } from "./schema";
export {
  DEFAULT_HARNESS_ID,
  DEFAULT_LEASE_DURATION_MS,
  PostgresStorage,
  type PostgresStorageOptions,
};
export { createNodePgDriver, createPgPool, fromPgPool, type NodePgDriverOptions };
export { fromPGlite, type PGliteDriverOptions, type PGliteLike };

export type PostgresStorageBaseOptions = Omit<PostgresStorageOptions, "harnessId">;

/**
 * Shared storage factory for multi-replica Web Servers.
 *
 * Holds a single shared `PgDriver` (e.g. one `pg.Pool` per server replica) and opens
 * lightweight `PostgresStorage` instances scoped by `harnessId`. Closing an individual
 * session's `PostgresStorage` expires its lease while retaining the generation row and
 * keeping the underlying connection pool open for other concurrent sessions.
 */
export interface PostgresStoragePool {
  /** Opens a writable `PostgresStorage` for `harnessId`, acquiring its writer lease. */
  open(
    harnessId: string,
    options?: Omit<PostgresStorageOptions, "harnessId">,
  ): Promise<PostgresStorage>;
  /** Opens a read-only `PostgresStorage` for `harnessId` without acquiring a writer lease. */
  openReadOnly(
    harnessId: string,
    options?: Omit<PostgresStorageOptions, "harnessId" | "readOnly">,
  ): Promise<PostgresStorage>;
  /** Closes the underlying shared driver / `pg.Pool` (call on graceful server shutdown). */
  close(): Promise<void>;
}

/** Wraps any `PgDriver` into a shared multi-session `PostgresStoragePool`. */
export function createStoragePoolFromDriver(
  sharedDriver: PgDriver,
  baseOptions: PostgresStorageBaseOptions = {},
): PostgresStoragePool {
  // Per-session storages share `reader`, `readTransaction`, `writeTransaction`, and `migratedSchemas`,
  // while making `close()` a no-op so closing one session never tears down the shared pool.
  const sessionDriver: PgDriver = {
    reader: sharedDriver.reader,
    readTransaction: (fn) => sharedDriver.readTransaction(fn),
    writeTransaction: (fn) => sharedDriver.writeTransaction(fn),
    migratedSchemas: sharedDriver.migratedSchemas,
    async close(): Promise<void> {},
  };

  return {
    open(harnessId, options) {
      return PostgresStorage.open(sessionDriver, {
        ...baseOptions,
        ...options,
        harnessId,
      });
    },
    openReadOnly(harnessId, options) {
      return PostgresStorage.open(sessionDriver, {
        ...baseOptions,
        ...options,
        harnessId,
        readOnly: true,
      });
    },
    close() {
      return sharedDriver.close();
    },
  };
}

/**
 * Creates a shared `PostgresStoragePool` for a multi-replica Web Server from a connection string,
 * `pg.PoolConfig`, or an existing `pg.Pool`.
 *
 * If a connection string or `PoolConfig` is passed, the pool is owned and ended on `storagePool.close()`.
 * If an existing `pg.Pool` is passed, `ownsPool` defaults to `false` unless explicitly set.
 */
export async function createPostgresStoragePool(
  connectionOrPool: string | PoolConfig | Pool,
  baseOptions: PostgresStorageBaseOptions & NodePgDriverOptions = {},
): Promise<PostgresStoragePool> {
  const isExistingPool =
    typeof connectionOrPool === "object" &&
    connectionOrPool !== null &&
    "connect" in connectionOrPool &&
    typeof connectionOrPool.connect === "function";

  const sharedDriver = isExistingPool
    ? fromPgPool(connectionOrPool as Pool, { ownsPool: baseOptions.ownsPool ?? false })
    : await createNodePgDriver(connectionOrPool as string | PoolConfig);

  return createStoragePoolFromDriver(sharedDriver, baseOptions);
}

/**
 * Opens a single `PostgresStorage` backed by an existing `pg.Pool` (`ownsPool` defaults to `false`).
 */
export function openPgPoolStorage(
  pool: Pool,
  options?: PostgresStorageOptions & NodePgDriverOptions,
): Promise<PostgresStorage> {
  const driver = fromPgPool(pool, { ownsPool: options?.ownsPool ?? false });
  return PostgresStorage.open(driver, options);
}

/**
 * Convenience helper to open a `PostgresStorage` backed by a newly created `node-postgres` (`pg`) pool.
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
