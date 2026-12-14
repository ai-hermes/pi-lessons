import { createHash } from "node:crypto";

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_IDENT_LENGTH = 63;

/**
 * Table names managed by PostgresStorage.
 *
 * Multi-session / multi-tenant isolation within a shared PostgreSQL deployment is achieved
 * via the `harness_id` primary-key prefix column on every table, while `options.schema`
 * controls which PostgreSQL schema holds the shared table set.
 */
const TABLE_NAMES = {
  durableSchema: "durable_schema",
  durableLeases: "durable_leases",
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
  /** Advisory transaction lock key used only during one-time DDL schema migration. */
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
    migrationLockKey: hashLockKey("pi-durable:migration", schemaName),
  };
}
