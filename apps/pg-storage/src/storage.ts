import type { Context } from "@earendil-works/chord/context";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  StorageRequestError,
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  type Page,
  type Seq,
  type Storage,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import {
  claimOf,
  CommitState,
  PendingWrites,
  prepareDocumentActions,
  type DocumentAction,
} from "./commit";
import {
  PostgresStorageClosedError,
  PostgresStorageLocked,
  PostgresStorageReadOnlyError,
} from "./errors";
import type { PgDriver, PgExecutor, PgWriterConnection } from "./executor";
import { applyPgMigrations } from "./migrations";
import { addressParts, decodeJsonb, isCurrentOnly, scopeColumns, toSafeInt } from "./rows";
import { cursorId, page, scanStart, type ScanStart } from "./scan";
import { createPgSchema, type PgSchema, type PgSchemaOptions } from "./schema";

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

export interface PostgresStorageOptions extends PgSchemaOptions {
  /**
   * Open without acquiring the single-writer advisory lock or running migrations.
   * All `commit()` calls reject with `PostgresStorageReadOnlyError`.
   */
  readonly readOnly?: boolean;
  /**
   * Milliseconds to poll for the PostgreSQL writer advisory lock before throwing `PostgresStorageLocked`.
   * Defaults to `0` (fail immediately if another writer holds the lock).
   */
  readonly lockTimeoutMs?: number;
  /**
   * Whether to automatically apply SQL migrations from `migrationsDir` on `open()`.
   * Defaults to `true`. Set to `false` when managing schema initialization externally.
   */
  readonly autoMigrate?: boolean;
  /**
   * Optional directory containing `<version>_<name>.sql` migration files.
   * Defaults to the package's `migrations/` directory.
   */
  readonly migrationsDir?: string;
  /**
   * Optional PostgreSQL `NOTIFY` channel to broadcast `{ seqFrom, seqTo, count }` after each non-empty commit.
   */
  readonly notify?: { readonly channel: string };
}

function scanSql(start: ScanStart): {
  readonly clause: string;
  readonly param: number;
  readonly direction: "ASC" | "DESC";
} {
  return start.order === "ascending"
    ? { clause: "id > $1", param: start.after ?? -1, direction: "ASC" }
    : { clause: "id < $1", param: start.after ?? Number.MAX_SAFE_INTEGER, direction: "DESC" };
}

function isAliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
  if (at === "current") return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

function watchCalls(executor: PgExecutor, calls: { failed: boolean }): PgExecutor {
  return {
    async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      try {
        return await executor.query<R>(sql, params);
      } catch (error) {
        calls.failed = true;
        throw error;
      }
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireAdvisoryLock(
  writer: PgWriterConnection,
  schema: PgSchema,
  lockTimeoutMs: number,
): Promise<void> {
  const [k1, k2] = schema.lockKey;
  const deadline = Date.now() + Math.max(0, lockTimeoutMs);

  while (true) {
    const res = await writer.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1::int, $2::int) AS locked",
      [k1, k2],
    );
    if (res.rows[0]?.locked === true) return;
    if (Date.now() >= deadline) {
      throw new PostgresStorageLocked(schema.schemaName);
    }
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}

/**
 * PostgreSQL implementation of `@earendil-works/pi-durable`'s `Storage` contract.
 *
 * - Single-writer semantics enforced via a PostgreSQL session advisory lock on a dedicated connection.
 * - Multi-batch `commit()` runs in one PostgreSQL transaction with upfront batch validation and
 *   bulk `jsonb_to_recordset` writes.
 * - Document materialization runs inside a `REPEATABLE READ READ ONLY` snapshot.
 */
export class PostgresStorage implements Storage {
  readonly #driver: PgDriver;
  readonly #writer: PgWriterConnection | undefined;
  readonly #schema: PgSchema;
  readonly #readOnly: boolean;
  readonly #notifyChannel: string | undefined;

  #nextId: number;
  #closed = false;
  #closing: Promise<void> | undefined;
  #inFlight = 0;
  #drained: (() => void) | undefined;

  private constructor(
    driver: PgDriver,
    writer: PgWriterConnection | undefined,
    schema: PgSchema,
    nextId: number,
    readOnly: boolean,
    notifyChannel: string | undefined,
  ) {
    this.#driver = driver;
    this.#writer = writer;
    this.#schema = schema;
    this.#nextId = nextId;
    this.#readOnly = readOnly;
    this.#notifyChannel = notifyChannel;
  }

  /** Opens and (unless `readOnly`) migrates durable storage over a `PgDriver`. */
  static async open(
    driver: PgDriver,
    options: PostgresStorageOptions = {},
  ): Promise<PostgresStorage> {
    const schema = createPgSchema(options);
    const readOnly = options.readOnly ?? false;
    const lockTimeoutMs = options.lockTimeoutMs ?? 0;
    let writer: PgWriterConnection | undefined;
    let lockHeld = false;

    try {
      if (!readOnly) {
        writer = await driver.acquireWriter();
        await acquireAdvisoryLock(writer, schema, lockTimeoutMs);
        lockHeld = true;
        if (options.autoMigrate ?? true) {
          await applyPgMigrations(writer, schema, { migrationsDir: options.migrationsDir });
        }
      }

      const queryExecutor: PgExecutor = writer ?? driver.reader;
      const metaRes = await queryExecutor.query<{ next_id: unknown; next_seq: unknown }>(
        `SELECT next_id, next_seq FROM ${schema.tables.durableMetadata} WHERE singleton = 1`,
      );
      const metadata = metaRes.rows[0];
      if (metadata === undefined) {
        throw new Error("Durable PostgreSQL metadata is missing");
      }

      const maxRes = await queryExecutor.query<{ max_id: unknown }>(
        `SELECT COALESCE(MAX(id), 1) AS max_id FROM ${schema.tables.recordIds}`,
      );
      const maxId = toSafeInt(maxRes.rows[0]?.max_id ?? 1, "record_ids.max_id");
      const nextId = Math.max(toSafeInt(metadata.next_id, "next_id"), maxId + 1);

      return new PostgresStorage(
        driver,
        writer,
        schema,
        nextId,
        readOnly,
        options.notify?.channel,
      );
    } catch (error) {
      if (writer !== undefined) {
        if (lockHeld) {
          try {
            const [k1, k2] = schema.lockKey;
            await writer.query("SELECT pg_advisory_unlock($1::int, $2::int)", [k1, k2]);
          } catch {
            // Preserve initialization error.
          }
        }
        try {
          await writer.release(!lockHeld);
        } catch {
          // Preserve initialization error.
        }
      }
      try {
        await driver.close();
      } catch {
        // Preserve initialization error.
      }
      throw error;
    }
  }

  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    this.#assertOpen();
    if (this.#readOnly || this.#writer === undefined) {
      throw new PostgresStorageReadOnlyError();
    }
    const writer = this.#writer;

    return this.#trackOperation(async () => {
      const seqs: Seq[] = [];
      let refused: { error: unknown } | undefined;
      let candidateNextId = this.#nextId;

      await writer.transaction(async (tx) => {
        const metaRes = await tx.query<{ next_id: unknown; next_seq: unknown }>(
          `SELECT next_id, next_seq FROM ${this.#schema.tables.durableMetadata} WHERE singleton = 1 FOR UPDATE`,
        );
        const metadata = metaRes.rows[0];
        if (metadata === undefined) {
          throw new Error("Durable PostgreSQL metadata is missing");
        }
        const storedNextId = toSafeInt(metadata.next_id, "next_id");
        let nextSeq = toSafeInt(metadata.next_seq, "next_seq");

        const state = await CommitState.read(tx, this.#schema.tables, batches);
        const pending = new PendingWrites();

        for (const writes of batches) {
          const checked = await this.#checkBatch(tx, state, pending, writes);
          if (checked.kind === "refused") {
            refused = { error: checked.refused };
            break;
          }
          const seq = nextSeq++ as Seq;
          state.apply(writes, checked.actions, seq);
          pending.add(writes, checked.actions, seq, state);
          seqs.push(seq);
          candidateNextId = Math.max(candidateNextId, this.#candidateNextId(writes));
        }

        await pending.flush(tx, this.#schema.tables);
        if (seqs.length > 0) {
          await tx.query(
            `UPDATE ${this.#schema.tables.durableMetadata} SET next_id = $1, next_seq = $2 WHERE singleton = 1`,
            [Math.max(storedNextId, candidateNextId), nextSeq],
          );
          if (this.#notifyChannel !== undefined) {
            const payload = JSON.stringify({
              schema: this.#schema.schemaName,
              seqFrom: seqs[0],
              seqTo: seqs[seqs.length - 1],
              count: seqs.length,
            });
            await tx.query("SELECT pg_notify($1, $2)", [this.#notifyChannel, payload]);
          }
        }
      });

      this.#nextId = Math.max(this.#nextId, candidateNextId);
      // Transaction committed: stored batches are durable.
      for (const [index, seq] of seqs.entries()) {
        receive(index, seq);
      }
      return refused === undefined
        ? { kind: "stored", stored: seqs.length }
        : { kind: "refused", stored: seqs.length, refused: refused.error };
    });
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.#assertOpen();
    if (!Number.isSafeInteger(this.#nextId)) {
      throw new Error("ID space is exhausted");
    }
    return this.#nextId++ as I;
  }

  conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
    return this.#trackOperation(() => this.#readConversation(id));
  }

  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<ConversationRecord, Cursor>> {
    return this.#trackOperation(async () => {
      const start = scanStart(query.order, cursor, "ascending");
      const scan = scanSql(start);
      const clauses = [scan.clause];
      const params: unknown[] = [scan.param];

      if (query.ownerConversationId !== undefined) {
        params.push(query.ownerConversationId);
        clauses.push(`owner_conversation_id = $${params.length}`);
      }
      if (query.ownerTaskId !== undefined) {
        params.push(query.ownerTaskId);
        clauses.push(`owner_task_id = $${params.length}`);
      }
      params.push(limit + 1);
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.conversations}
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ${scan.direction}
         LIMIT $${params.length}`,
        params,
      );
      return page(
        res.rows.map((r) => decodeJsonb<ConversationRecord>(r.record)),
        limit,
        start.order,
      );
    });
  }

  entry(
    id: EntryId,
    context: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    context?: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    return this.#trackOperation(() => this.#readEntry(idOrConversationId, idOrContext, context));
  }

  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    _context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.#trackOperation(() =>
      this.#readLatestHeadMarker(conversationId, atOrBeforeEntryId),
    );
  }

  scanEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<EntryRecord, Cursor>> {
    return this.#trackOperation(() => this.#readEntries(query, limit, cursor));
  }

  task(id: TaskId, _context: Context): Promise<StoredTask | undefined> {
    return this.#trackOperation(async () => {
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.tasks} WHERE id = $1`,
        [id],
      );
      const row = res.rows[0];
      return row === undefined ? undefined : decodeJsonb<StoredTask>(row.record);
    });
  }

  scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<StoredTask, Cursor>> {
    return this.#trackOperation(async () => {
      const start = scanStart(query.order, cursor, "ascending");
      const scan = scanSql(start);
      const clauses = [scan.clause];
      const params: unknown[] = [scan.param];

      if (query.conversationId !== undefined) {
        params.push(query.conversationId);
        clauses.push(`conversation_id = $${params.length}`);
      }
      if (query.kind !== undefined) {
        params.push(query.kind);
        clauses.push(`kind = $${params.length}`);
      }
      if (query.status !== undefined) {
        params.push(query.status);
        clauses.push(`status = $${params.length}`);
      }
      if (query.abortRequested !== undefined) {
        params.push(query.abortRequested);
        clauses.push(`abort_requested = $${params.length}`);
      }
      if (query.background !== undefined) {
        params.push(query.background);
        clauses.push(`background = $${params.length}`);
      }
      params.push(limit + 1);
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.tasks}
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ${scan.direction}
         LIMIT $${params.length}`,
        params,
      );
      return page(
        res.rows.map((r) => decodeJsonb<StoredTask>(r.record)),
        limit,
        start.order,
      );
    });
  }

  submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    return this.#trackOperation(async () => {
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.submissions} WHERE id = $1`,
        [id],
      );
      const row = res.rows[0];
      return row === undefined ? undefined : decodeJsonb<SubmissionRecord>(row.record);
    });
  }

  scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<SubmissionRecord, Cursor>> {
    return this.#trackOperation(async () => {
      const start = scanStart(query.order, cursor, "ascending");
      const scan = scanSql(start);
      const clauses = [scan.clause];
      const params: unknown[] = [scan.param];

      if (query.conversationId !== undefined) {
        params.push(query.conversationId);
        clauses.push(`conversation_id = $${params.length}`);
      }
      if (query.status !== undefined) {
        params.push(query.status);
        clauses.push(`status = $${params.length}`);
      }
      params.push(limit + 1);
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.submissions}
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ${scan.direction}
         LIMIT $${params.length}`,
        params,
      );
      return page(
        res.rows.map((r) => decodeJsonb<SubmissionRecord>(r.record)),
        limit,
        start.order,
      );
    });
  }

  submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    _context: Context,
  ): Promise<SubmissionRecord | undefined> {
    return this.#trackOperation(async () => {
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.submissions}
         WHERE conversation_id = $1 AND request_id = $2
         LIMIT 1`,
        [conversationId, requestId],
      );
      const row = res.rows[0];
      return row === undefined ? undefined : decodeJsonb<SubmissionRecord>(row.record);
    });
  }

  findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    _context: Context,
  ): Promise<DocumentRecord | undefined> {
    return this.#trackOperation(async () => {
      const parts = addressParts(address);
      const sql =
        at === "current"
          ? `SELECT record FROM ${this.#schema.tables.documents}
             WHERE kind = $1 AND scope_kind = $2 AND owner_id = $3 AND family = $4 AND key_value = $5
               AND retired_at IS NULL
             ORDER BY created_at DESC LIMIT 1`
          : `SELECT record FROM ${this.#schema.tables.documents}
             WHERE kind = $1 AND scope_kind = $2 AND owner_id = $3 AND family = $4 AND key_value = $5
               AND created_at <= $6 AND (retired_at IS NULL OR retired_at > $7)
             ORDER BY created_at DESC LIMIT 1`;
      const params: unknown[] = [
        parts.kind,
        parts.scopeKind,
        parts.ownerId,
        parts.family,
        parts.keyValue,
      ];
      if (at !== "current") params.push(at, at);
      const res = await this.#driver.reader.query<{ record: unknown }>(sql, params);
      const row = res.rows[0];
      return row === undefined ? undefined : decodeJsonb<DocumentRecord>(row.record);
    });
  }

  document(
    id: DocumentId,
    at: DocumentPoint,
    _context: Context,
  ): Promise<StoredDocument | undefined> {
    return this.#trackOperation(() =>
      // Repeatable-read snapshot ensures the document record, base revision, and delta tail are consistent.
      this.#driver.readTransaction((tx) => this.#materializeDocument(tx, id, at)),
    );
  }

  scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<DocumentRecord, Cursor>> {
    return this.#trackOperation(async () => {
      const scope = scopeColumns(query.scope);
      const clauses = ["scope_kind = $1", "owner_id = $2", "id > $3"];
      const params: unknown[] = [scope.scopeKind, scope.ownerId, cursorId(cursor) ?? -1];

      if (query.kind !== undefined) {
        params.push(query.kind);
        clauses.push(`kind = $${params.length}`);
      }
      if (query.at === "current") {
        clauses.push("retired_at IS NULL");
      } else {
        params.push(query.at);
        const atIdx1 = params.length;
        params.push(query.at);
        const atIdx2 = params.length;
        clauses.push(`created_at <= $${atIdx1}`, `(retired_at IS NULL OR retired_at > $${atIdx2})`);
      }
      params.push(limit + 1);
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.documents}
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ASC
         LIMIT $${params.length}`,
        params,
      );
      return page(
        res.rows.map((r) => decodeJsonb<DocumentRecord>(r.record)),
        limit,
      );
    });
  }

  close(_context: Context): Promise<void> {
    if (this.#closing === undefined) {
      this.#closed = true;
      this.#closing = this.#closeInternal();
    }
    return this.#closing;
  }

  async #closeInternal(): Promise<void> {
    if (this.#inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.#drained = resolve;
      });
    }
    if (this.#writer !== undefined) {
      const [k1, k2] = this.#schema.lockKey;
      let unlockFailed = false;
      try {
        await this.#writer.query("SELECT pg_advisory_unlock($1::int, $2::int)", [k1, k2]);
      } catch {
        unlockFailed = true;
      }
      try {
        await this.#writer.release(unlockFailed);
      } catch {
        // Ignore release error during close.
      }
    }
    await this.#driver.close();
  }

  async #trackOperation<T>(op: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    this.#inFlight++;
    try {
      return await op();
    } finally {
      if (--this.#inFlight === 0) {
        this.#drained?.();
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new PostgresStorageClosedError();
    }
  }

  async #checkBatch(
    tx: PgExecutor,
    state: CommitState,
    pending: PendingWrites,
    writes: readonly StorageWrite[],
  ): Promise<
    | { readonly kind: "checked"; readonly actions: Map<DocumentId, DocumentAction> }
    | { readonly kind: "refused"; readonly refused: unknown }
  > {
    let actions: Map<DocumentId, DocumentAction>;
    try {
      actions = prepareDocumentActions(writes);
      state.check(writes, actions);
    } catch (error) {
      return { kind: "refused", refused: error };
    }
    if (![...actions.values()].some((action) => action.copy !== undefined)) {
      return { kind: "checked", actions };
    }
    await pending.flush(tx, this.#schema.tables);
    const calls = { failed: false };
    try {
      await this.#resolveCopies(watchCalls(tx, calls), actions);
    } catch (error) {
      if (calls.failed) throw error;
      return { kind: "refused", refused: error };
    }
    return { kind: "checked", actions };
  }

  async #resolveCopies(
    executor: PgExecutor,
    actions: Map<DocumentId, DocumentAction>,
  ): Promise<void> {
    for (const [id, action] of actions) {
      if (action.copy === undefined) continue;
      try {
        const stored = await this.#materializeDocument(
          executor,
          action.copy.id,
          action.copy.at,
        );
        if (stored === undefined) {
          throw new Error(`Fork source document ${action.copy.id} cannot be read`);
        }
        const create = action.create!;
        if (
          stored.record.scope.kind !== "conversation" ||
          create.scope.kind !== "conversation" ||
          stored.record.kind !== create.kind ||
          stored.record.key !== create.key ||
          stored.record.history !== create.history ||
          stored.record.fork !== create.fork
        ) {
          throw new Error(
            `Fork source document ${action.copy.id} does not match the copied record`,
          );
        }
        action.content = { kind: "base", version: stored.version, value: stored.value };
      } catch (error) {
        throw new Error(`Document copy ${id} was rejected`, { cause: error });
      }
    }
  }

  async #materializeDocument(
    executor: PgExecutor,
    id: DocumentId,
    at: DocumentPoint,
  ): Promise<StoredDocument | undefined> {
    const docRes = await executor.query<{ record: unknown }>(
      `SELECT record FROM ${this.#schema.tables.documents} WHERE id = $1`,
      [id],
    );
    const row = docRes.rows[0];
    if (row === undefined) return undefined;
    const record = decodeJsonb<DocumentRecord>(row.record);

    if (at !== "current" && isCurrentOnly(record)) {
      throw new StorageRequestError(`Document ${id} does not retain historical content`);
    }
    if (!isAliveAt(record, at)) return undefined;

    const upper = at === "current" ? Number.MAX_SAFE_INTEGER : at;
    const baseRes = await executor.query<{
      seq: unknown;
      kind: string;
      version: number;
      content: unknown;
    }>(
      `SELECT seq, kind, version, content FROM ${this.#schema.tables.documentRevisions}
       WHERE document_id = $1 AND kind = 'base' AND seq <= $2
       ORDER BY seq DESC LIMIT 1`,
      [id, upper],
    );
    const base = baseRes.rows[0];
    if (base === undefined) {
      throw new Error(`Document ${id} is missing a required base`);
    }

    const baseSeq = toSafeInt(base.seq, "document_revisions.seq");
    const baseVersion = Number(base.version);
    let value = decodeJsonb<StoredDocument["value"]>(base.content);

    const tailRes = await executor.query<{
      seq: unknown;
      kind: string;
      version: number;
      content: unknown;
    }>(
      `SELECT seq, kind, version, content FROM ${this.#schema.tables.documentRevisions}
       WHERE document_id = $1 AND seq > $2 AND seq <= $3
       ORDER BY seq ASC`,
      [id, baseSeq, upper],
    );
    for (const revision of tailRes.rows) {
      if (revision.kind !== "delta" || Number(revision.version) !== baseVersion) {
        throw new Error(`Document ${id} crosses a stored version boundary without a base`);
      }
      value = apply(value, decodeJsonb<readonly Op[]>(revision.content));
    }
    return { record, version: baseVersion, value, deltasSinceBase: tailRes.rows.length };
  }

  async #readConversation(id: ConversationId): Promise<ConversationRecord | undefined> {
    const res = await this.#driver.reader.query<{ record: unknown }>(
      `SELECT record FROM ${this.#schema.tables.conversations} WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row === undefined ? undefined : decodeJsonb<ConversationRecord>(row.record);
  }

  async #readEntry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    context?: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    const id =
      context === undefined
        ? (idOrConversationId as EntryId)
        : typeof idOrContext === "number"
          ? (idOrContext as EntryId)
          : undefined;
    if (id === undefined) {
      throw new StorageRequestError("Storage.entry() requires an entry ID");
    }

    let conversation: ConversationRecord | undefined;
    if (context !== undefined) {
      const conversationId = idOrConversationId as ConversationId;
      conversation = await this.#readConversation(conversationId);
      if (conversation === undefined) {
        throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
      }
    }

    const res = await this.#driver.reader.query<{ record: unknown; commit_seq: unknown }>(
      `SELECT record, commit_seq FROM ${this.#schema.tables.entries} WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (row === undefined) return undefined;

    const entry = decodeJsonb<EntryRecord>(row.record);
    if (conversation !== undefined) {
      let upperEntryId = Number.POSITIVE_INFINITY;
      while (conversation.id !== entry.conversationId) {
        if (conversation.parent === undefined) return undefined;
        upperEntryId = Math.min(upperEntryId, conversation.parent.at);
        const parent = await this.#readConversation(conversation.parent.conversationId);
        if (parent === undefined) return undefined;
        conversation = parent;
      }
      if (entry.id > upperEntryId) return undefined;
    }

    return { entry, commitSeq: toSafeInt(row.commit_seq, "entries.commit_seq") as Seq };
  }

  async #readLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    let conversation = await this.#readConversation(conversationId);
    if (conversation === undefined) {
      throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    }
    let upper: number | undefined = atOrBeforeEntryId;

    while (true) {
      const res =
        upper === undefined
          ? await this.#driver.reader.query<{ record: unknown }>(
              `SELECT record FROM ${this.#schema.tables.entries}
               WHERE conversation_id = $1 AND head IS NOT NULL
               ORDER BY id DESC LIMIT 1`,
              [conversation.id],
            )
          : await this.#driver.reader.query<{ record: unknown }>(
              `SELECT record FROM ${this.#schema.tables.entries}
               WHERE conversation_id = $1 AND head IS NOT NULL AND id <= $2
               ORDER BY id DESC LIMIT 1`,
              [conversation.id, upper],
            );
      if (res.rows[0] !== undefined) {
        return decodeJsonb<EntryRecord & { readonly head: EntryId }>(res.rows[0].record);
      }
      if (conversation.parent === undefined) return undefined;
      upper =
        upper === undefined
          ? conversation.parent.at
          : Math.min(upper, conversation.parent.at);
      const parent = await this.#readConversation(conversation.parent.conversationId);
      if (parent === undefined) return undefined;
      conversation = parent;
    }
  }

  async #readEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Page<EntryRecord, Cursor>> {
    const { order, after } = scanStart(query.order, cursor, "descending");
    if (order === "ascending") {
      return this.#readEntriesAscending(query, limit, after);
    }

    let conversation = await this.#readConversation(query.conversationId);
    if (conversation === undefined) {
      throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
    }
    let upper: number | undefined = query.maxEntryId;
    if (after !== undefined) {
      upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
    }

    const values: EntryRecord[] = [];
    while (true) {
      const clauses = ["conversation_id = $1"];
      const params: unknown[] = [conversation.id];
      if (query.minEntryId !== undefined) {
        params.push(query.minEntryId);
        clauses.push(`id >= $${params.length}`);
      }
      if (upper !== undefined) {
        params.push(upper);
        clauses.push(`id <= $${params.length}`);
      }
      params.push(limit + 1 - values.length);
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.entries}
         WHERE ${clauses.join(" AND ")}
         ORDER BY id DESC
         LIMIT $${params.length}`,
        params,
      );
      for (const row of res.rows) {
        values.push(decodeJsonb<EntryRecord>(row.record));
      }
      if (values.length > limit || conversation.parent === undefined) break;
      upper =
        upper === undefined
          ? conversation.parent.at
          : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      const parent = await this.#readConversation(conversation.parent.conversationId);
      if (parent === undefined) break;
      conversation = parent;
    }
    return page(values, limit, "descending");
  }

  async #readEntriesAscending(
    query: EntryQuery,
    limit: number,
    after: number | undefined,
  ): Promise<Page<EntryRecord, Cursor>> {
    const segments: { conversationId: ConversationId; upper: number | undefined }[] = [];
    let conversation = await this.#readConversation(query.conversationId);
    if (conversation === undefined) {
      throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
    }
    let upper: number | undefined = query.maxEntryId;
    while (true) {
      segments.push({ conversationId: conversation.id, upper });
      if (conversation.parent === undefined) break;
      upper =
        upper === undefined
          ? conversation.parent.at
          : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      const parent = await this.#readConversation(conversation.parent.conversationId);
      if (parent === undefined) break;
      conversation = parent;
    }

    let lower: number | undefined = query.minEntryId;
    if (after !== undefined) {
      lower = Math.max(lower ?? after + 1, after + 1);
    }

    const values: EntryRecord[] = [];
    for (const segment of segments.reverse()) {
      const clauses = ["conversation_id = $1"];
      const params: unknown[] = [segment.conversationId];
      if (lower !== undefined) {
        params.push(lower);
        clauses.push(`id >= $${params.length}`);
      }
      if (segment.upper !== undefined) {
        params.push(segment.upper);
        clauses.push(`id <= $${params.length}`);
      }
      params.push(limit + 1 - values.length);
      const res = await this.#driver.reader.query<{ record: unknown }>(
        `SELECT record FROM ${this.#schema.tables.entries}
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ASC
         LIMIT $${params.length}`,
        params,
      );
      for (const row of res.rows) {
        values.push(decodeJsonb<EntryRecord>(row.record));
      }
      if (values.length > limit) break;
    }
    return page(values, limit, "ascending");
  }

  #candidateNextId(writes: readonly StorageWrite[]): number {
    let nextId = this.#nextId;
    for (const write of writes) {
      const id = claimOf(write)?.id;
      if (id !== undefined) nextId = Math.max(nextId, id + 1);
    }
    return nextId;
  }
}
