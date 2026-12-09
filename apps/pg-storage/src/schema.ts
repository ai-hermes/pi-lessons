import { createHash } from "node:crypto";

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_IDENT_LENGTH = 63;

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

const INDEX_NAMES = {
  conversationsByOwnerConversation: "conversations_by_owner_conversation",
  conversationsByOwnerTask: "conversations_by_owner_task",
  entriesByConversation: "entries_by_conversation",
  entryHeadsByConversation: "entry_heads_by_conversation",
  tasksByStatus: "tasks_by_status",
  tasksByConversation: "tasks_by_conversation",
  tasksByKind: "tasks_by_kind",
  tasksByAbortRequested: "tasks_by_abort_requested",
  tasksByBackground: "tasks_by_background",
  submissionsByRequest: "submissions_by_request",
  submissionsByConversation: "submissions_by_conversation",
  submissionsByStatus: "submissions_by_status",
  documentsByAddress: "documents_by_address",
  documentsByScope: "documents_by_scope",
  documentsByScopeKind: "documents_by_scope_kind",
  documentRevisionsByKind: "document_revisions_by_kind",
} as const;

export type PgTableKey = keyof typeof TABLE_NAMES;
export type PgIndexKey = keyof typeof INDEX_NAMES;

export interface PgSchemaOptions {
  /** PostgreSQL schema name. Defaults to `"public"`. */
  readonly schema?: string;
  /** Optional prefix prepended to every table and index name. */
  readonly prefix?: string;
}

export interface PgSchema {
  readonly schemaName: string;
  readonly quotedSchema: string;
  readonly prefix: string;
  /** Schema-qualified quoted table identifiers, e.g. `"public"."entries"`. */
  readonly tables: Record<PgTableKey, string>;
  /** Unqualified quoted index identifiers for CREATE INDEX. */
  readonly indexes: Record<PgIndexKey, string>;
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

function hashLockKey(namespace: string, schemaName: string, prefix: string): readonly [number, number] {
  const digest = createHash("sha256")
    .update(`${namespace}\0${schemaName}\0${prefix}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export function createPgSchema(options: PgSchemaOptions = {}): PgSchema {
  const schemaName = options.schema ?? "public";
  const prefix = options.prefix ?? "";

  validateIdentifier(schemaName, "schema");
  if (prefix !== "") {
    validateIdentifier(prefix, "prefix");
  }

  const quotedSchema = quoteIdent(schemaName);

  const tables = {} as Record<PgTableKey, string>;
  for (const [key, raw] of Object.entries(TABLE_NAMES) as [PgTableKey, string][]) {
    const full = `${prefix}${raw}`;
    if (full.length > MAX_IDENT_LENGTH) {
      throw new Error(`Prefixed table name "${full}" exceeds ${MAX_IDENT_LENGTH} bytes`);
    }
    tables[key] = `${quotedSchema}.${quoteIdent(full)}`;
  }

  const indexes = {} as Record<PgIndexKey, string>;
  for (const [key, raw] of Object.entries(INDEX_NAMES) as [PgIndexKey, string][]) {
    const full = `${prefix}${raw}`;
    if (full.length > MAX_IDENT_LENGTH) {
      throw new Error(`Prefixed index name "${full}" exceeds ${MAX_IDENT_LENGTH} bytes`);
    }
    indexes[key] = quoteIdent(full);
  }

  return {
    schemaName,
    quotedSchema,
    prefix,
    tables,
    indexes,
    lockKey: hashLockKey("pi-durable:writer", schemaName, prefix),
    migrationLockKey: hashLockKey("pi-durable:migration", schemaName, prefix),
  };
}
