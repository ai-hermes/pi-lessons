import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PgWriterConnection } from "./executor";
import type { PgSchema } from "./schema";

export interface PgMigration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export interface ApplyPgMigrationsOptions {
  /** Directory containing `<version>_<name>.sql` files. Defaults to `migrations/`. */
  readonly migrationsDir?: string;
}

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

const MIGRATION_FILE_RE = /^(\d+)_(.+)\.sql$/;

function splitSqlStatements(sql: string): string[] {
  const withoutLineComments = sql.replace(/--[^\n]*/g, "");
  return withoutLineComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Loads and sorts `<version>_<name>.sql` migration files from a directory. */
export function loadPgMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): readonly PgMigration[] {
  const entries = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const migrations: PgMigration[] = [];
  const seenVersions = new Set<number>();

  for (const file of entries) {
    const match = MIGRATION_FILE_RE.exec(file);
    if (!match) {
      throw new Error(
        `Invalid migration filename "${file}": expected "<version>_<name>.sql" (e.g. "001_init.sql")`,
      );
    }
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version) || version <= 0) {
      throw new Error(`Invalid migration version in "${file}": must be a positive integer`);
    }
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version ${version} in "${file}"`);
    }
    seenVersions.add(version);

    const sql = readFileSync(join(dir, file), "utf8");
    migrations.push({
      version,
      name: file,
      statements: splitSqlStatements(sql),
    });
  }

  migrations.sort((a, b) => a.version - b.version);
  return migrations;
}

export async function applyPgMigrations(
  writer: PgWriterConnection,
  schema: PgSchema,
  options: ApplyPgMigrationsOptions = {},
): Promise<void> {
  const migrations = loadPgMigrations(options.migrationsDir);
  const [lockK1, lockK2] = schema.migrationLockKey;

  await writer.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [lockK1, lockK2]);
    if (schema.schemaName !== "public") {
      await tx.query(`CREATE SCHEMA IF NOT EXISTS ${schema.quotedSchema}`);
    }
    await tx.query(`SET LOCAL search_path TO ${schema.quotedSchema}`);

    await tx.query(`CREATE TABLE IF NOT EXISTS durable_schema (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const existing = await tx.query<{ version: number }>(
      `SELECT version FROM durable_schema ORDER BY version`,
    );
    const applied = new Set(existing.rows.map((r) => Number(r.version)));

    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      for (const stmt of migration.statements) {
        await tx.query(stmt);
      }
      await tx.query(`INSERT INTO durable_schema (version) VALUES ($1)`, [migration.version]);
    }
  });
}
