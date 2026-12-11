import { createHash } from "node:crypto";

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_IDENT_LENGTH = 63;

/**
 * Table names managed by PostgresStorage.
 *
 * Multi-instance isolation uses PostgreSQL schemas (`options.schema`) rather than
 * table name prefixes. If you ever need table prefixes inside a shared schema,
 * prepend the validated prefix to these table names and to the table/index names
 * in `migrations.ts`, and include the prefix in `hashLockKey`.
 */
const TABLE_NAMES = {
  durableSchema: "durable_schema",
  durableMetadata: "durable_metadata",
  recordIds: "record_ids",
  conversations: "conversations",
  entries: "entries",
  tasks: "tasks",
  submissions: "submissions",
  documents: "documents",
  documentRevisions: "document_revisions",
} as const;

export type PgTableKey = keyof typeof TABLE_NAMES;

export interface PgSchemaOptions {
  /** PostgreSQL schema name. Defaults to `"public"`. */
  readonly schema?: string;
}

export interface PgSchema {
  readonly schemaName: string;
  readonly quotedSchema: string;
  /** Schema-qualified quoted table identifiers, e.g. `"public"."entries"`. */
  readonly tables: Record<PgTableKey, string>;
  /** Two signed 32-bit integers used with pg_try_advisory_lock(int4, int4). */
  readonly lockKey: readonly [number, number];
  /** Separate advisory key for schema migrations. */
  readonly migrationLockKey: readonly [number, number];
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function validateIdentifier(value: string, label: string): void {
  if (!IDENT_RE.test(value)) {
    throw new Error(
      `Invalid PostgreSQL ${label} "${value}": must match ${IDENT_RE.source}`,
    );
  }
  if (value.length > MAX_IDENT_LENGTH) {
    throw new Error(
      `Invalid PostgreSQL ${label} "${value}": exceeds ${MAX_IDENT_LENGTH} bytes`,
    );
  }
  if (value.toLowerCase().startsWith("pg_")) {
    throw new Error(
      `Invalid PostgreSQL ${label} "${value}": cannot start with reserved prefix "pg_"`,
    );
  }
}

function hashLockKey(namespace: string, schemaName: string): readonly [number, number] {
  const digest = createHash("sha256")
    .update(`${namespace}\0${schemaName}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export function createPgSchema(options: PgSchemaOptions = {}): PgSchema {
  const schemaName = options.schema ?? "public";
  validateIdentifier(schemaName, "schema");

  const quotedSchema = quoteIdent(schemaName);
  const tables = {} as Record<PgTableKey, string>;
  for (const [key, raw] of Object.entries(TABLE_NAMES) as [PgTableKey, string][]) {
    tables[key] = `${quotedSchema}.${quoteIdent(raw)}`;
  }

  return {
    schemaName,
    quotedSchema,
    tables,
    lockKey: hashLockKey("pi-durable:writer", schemaName),
    migrationLockKey: hashLockKey("pi-durable:migration", schemaName),
  };
}
