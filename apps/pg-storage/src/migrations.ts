import type { PgWriterConnection } from "./executor";
import type { PgSchema } from "./schema";

export interface PgMigration {
  readonly version: number;
  readonly statements: readonly string[];
}

export function createPgMigrations(schema: PgSchema): readonly PgMigration[] {
  const { tables, indexes } = schema;

  const v1: readonly string[] = [
    `CREATE TABLE IF NOT EXISTS ${tables.durableMetadata} (
      singleton SMALLINT PRIMARY KEY CHECK (singleton = 1),
      next_id BIGINT NOT NULL,
      next_seq BIGINT NOT NULL
    )`,
    `INSERT INTO ${tables.durableMetadata} (singleton, next_id, next_seq)
      VALUES (1, 2, 1)
      ON CONFLICT (singleton) DO NOTHING`,

    `CREATE TABLE IF NOT EXISTS ${tables.recordIds} (
      id BIGINT PRIMARY KEY,
      record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document'))
    )`,

    `CREATE TABLE IF NOT EXISTS ${tables.conversations} (
      id BIGINT PRIMARY KEY,
      owner_conversation_id BIGINT,
      owner_task_id BIGINT,
      record JSONB NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexes.conversationsByOwnerConversation}
      ON ${tables.conversations} (owner_conversation_id, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.conversationsByOwnerTask}
      ON ${tables.conversations} (owner_task_id, id)`,

    `CREATE TABLE IF NOT EXISTS ${tables.entries} (
      id BIGINT PRIMARY KEY,
      conversation_id BIGINT NOT NULL,
      head BIGINT,
      commit_seq BIGINT NOT NULL,
      record JSONB NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexes.entriesByConversation}
      ON ${tables.entries} (conversation_id, id DESC)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.entryHeadsByConversation}
      ON ${tables.entries} (conversation_id, id DESC)
      WHERE head IS NOT NULL`,

    `CREATE TABLE IF NOT EXISTS ${tables.tasks} (
      id BIGINT PRIMARY KEY,
      conversation_id BIGINT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
      abort_requested BOOLEAN NOT NULL,
      background BOOLEAN NOT NULL,
      record JSONB NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexes.tasksByStatus} ON ${tables.tasks} (status, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.tasksByConversation} ON ${tables.tasks} (conversation_id, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.tasksByKind} ON ${tables.tasks} (kind, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.tasksByAbortRequested} ON ${tables.tasks} (abort_requested, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.tasksByBackground} ON ${tables.tasks} (background, id)`,

    `CREATE TABLE IF NOT EXISTS ${tables.submissions} (
      id BIGINT PRIMARY KEY,
      conversation_id BIGINT NOT NULL,
      request_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
      record JSONB NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexes.submissionsByRequest}
      ON ${tables.submissions} (conversation_id, request_id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.submissionsByConversation}
      ON ${tables.submissions} (conversation_id, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.submissionsByStatus}
      ON ${tables.submissions} (status, id)`,

    `CREATE TABLE IF NOT EXISTS ${tables.documents} (
      id BIGINT PRIMARY KEY,
      kind TEXT NOT NULL,
      family SMALLINT NOT NULL CHECK (family IN (0, 1)),
      key_value TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
      owner_id BIGINT NOT NULL,
      created_at BIGINT NOT NULL,
      retired_at BIGINT,
      record JSONB NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexes.documentsByAddress}
      ON ${tables.documents} (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.documentsByScope}
      ON ${tables.documents} (scope_kind, owner_id, id)`,
    `CREATE INDEX IF NOT EXISTS ${indexes.documentsByScopeKind}
      ON ${tables.documents} (scope_kind, owner_id, kind, id)`,

    `CREATE TABLE IF NOT EXISTS ${tables.documentRevisions} (
      document_id BIGINT NOT NULL,
      seq BIGINT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
      version INTEGER NOT NULL,
      content JSONB NOT NULL,
      PRIMARY KEY (document_id, seq)
    )`,
    `CREATE INDEX IF NOT EXISTS ${indexes.documentRevisionsByKind}
      ON ${tables.documentRevisions} (document_id, kind, seq DESC)`,
  ];

  return [{ version: 1, statements: v1 }];
}

export async function applyPgMigrations(
  writer: PgWriterConnection,
  schema: PgSchema,
): Promise<void> {
  const migrations = createPgMigrations(schema);
  const [lockK1, lockK2] = schema.migrationLockKey;

  await writer.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [lockK1, lockK2]);
    if (schema.schemaName !== "public") {
      await tx.query(`CREATE SCHEMA IF NOT EXISTS ${schema.quotedSchema}`);
    }
    await tx.query(`CREATE TABLE IF NOT EXISTS ${schema.tables.durableSchema} (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const existing = await tx.query<{ version: number }>(
      `SELECT version FROM ${schema.tables.durableSchema} ORDER BY version`,
    );
    const applied = new Set(existing.rows.map((r) => Number(r.version)));

    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      for (const stmt of migration.statements) {
        await tx.query(stmt);
      }
      await tx.query(
        `INSERT INTO ${schema.tables.durableSchema} (version) VALUES ($1)`,
        [migration.version],
      );
    }
  });
}
