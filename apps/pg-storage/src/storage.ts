import { randomUUID } from "node:crypto";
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
  PostgresStorageLeaseLostError,
  PostgresStorageLocked,
  PostgresStorageReadOnlyError,
} from "./errors";
import type { PgDriver, PgExecutor } from "./executor";
import { applyPgMigrations } from "./migrations";
import {
  addressParts,
  decodeJsonb,
  isCurrentOnly,
  scopeColumns,
  toNextIdCounter,
  toSafeInt,
} from "./rows";
import { cursorId, page, scanStart, type ScanStart } from "./scan";
import { createPgSchema, type PgSchema, type PgSchemaOptions } from "./schema";

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

export const DEFAULT_HARNESS_ID = "default";
export const DEFAULT_LEASE_DURATION_MS = 30_000;

export interface PostgresStorageOptions extends PgSchemaOptions {
  /**
   * Logical partition / session identifier within the shared PostgreSQL tables.
   * Each distinct `harnessId` has its own isolated ID space (`ROOT_CONVERSATION_ID = 1`),
   * commit sequence, and writer lease, enabling horizontal scaling across multiple server replicas.
   * Defaults to `"default"`.
   */
  readonly harnessId?: string;
  /**
   * Optional owner label recorded in `durable_leases.owner_id` (e.g. `"pod-1"`).
   * A unique instance UUID is always appended, so every `open()` yields a distinct `owner_id`.
   *
   * `owner_id` is part of the fencing check, not just a diagnostic label: `commit()`, lease renewal and
   * release all require it to still match, so a stale instance is rejected even when `fencing_token`
   * happens to match again (e.g. after the lease row was removed by an older writer or by a cleanup job).
   * The per-open UUID suffix is therefore a correctness requirement — never replace it with a stable
   * pod name, or a restarted replica could reuse a previous owner's identity.
   */
  readonly ownerId?: string;
  /**
   * Open without acquiring a writer lease or running migrations.
   * All `commit()` calls reject with `PostgresStorageReadOnlyError`.
   */
  readonly readOnly?: boolean;
  /**
   * Lease TTL in milliseconds before an unresponsive/crashed replica's lease can be taken over.
   * Evaluated entirely using PostgreSQL's server clock (`CLOCK_TIMESTAMP()`).
   * Defaults to `30_000` (30 seconds).
   */
  readonly leaseDurationMs?: number;
  /**
   * Background heartbeat interval in milliseconds for renewing the writer lease.
   * Defaults to `Math.max(25, Math.floor(leaseDurationMs / 3))`. Pass `0` to disable background heartbeats.
   */
  readonly leaseRenewIntervalMs?: number;
  /**
   * Milliseconds to poll for the `harnessId` writer lease before throwing `PostgresStorageLocked`.
   * Defaults to `0` (fail immediately if another active writer holds the lease).
   */
  readonly lockTimeoutMs?: number;
  /**
   * Whether to automatically apply SQL migrations from `migrationsDir` on `open()`.
   * Defaults to `true` (cached per `PgDriver` instance). Set to `false` when managing DDL externally.
   */
  readonly autoMigrate?: boolean;
  /**
   * Optional directory containing `<version>_<name>.sql` migration files.
   * Defaults to the package's `migrations/` directory.
   */
  readonly migrationsDir?: string;
  /**
   * Optional PostgreSQL `NOTIFY` channel to broadcast `{ schema, harnessId, seqFrom, seqTo, count }` after each non-empty commit.
   */
  readonly notify?: { readonly channel: string };
}

function scanSql(
  start: ScanStart,
  paramIndex: number,
): {
  readonly clause: string;
  readonly param: number;
  readonly direction: "ASC" | "DESC";
} {
  return start.order === "ascending"
    ? { clause: `id > $${paramIndex}`, param: start.after ?? -1, direction: "ASC" }
    : {
        clause: `id < $${paramIndex}`,
        param: start.after ?? Number.MAX_SAFE_INTEGER,
        direction: "DESC",
      };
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

/** Keep the generation forever; clearing the owner also fences any in-flight heartbeat. */
async function releaseHarnessLease(
  executor: PgExecutor,
  schema: PgSchema,
  harnessId: string,
  ownerId: string,
  fencingToken: number,
): Promise<void> {
  await executor.query(
    `UPDATE ${schema.tables.durableLeases}
     SET owner_id = '', expires_at = CLOCK_TIMESTAMP(), updated_at = CLOCK_TIMESTAMP()
     WHERE harness_id = $1 AND owner_id = $2 AND fencing_token = $3`,
    [harnessId, ownerId, fencingToken],
  );
}

async function acquireHarnessLease(
  executor: PgExecutor,
  schema: PgSchema,
  harnessId: string,
  ownerId: string,
  leaseDurationMs: number,
  lockTimeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + Math.max(0, lockTimeoutMs);

  while (true) {
    const res = await executor.query<{ fencing_token: unknown }>(
      `INSERT INTO ${schema.tables.durableLeases}
         (harness_id, owner_id, fencing_token, expires_at, updated_at)
       VALUES ($1, $2, 1, CLOCK_TIMESTAMP() + ($3::bigint * INTERVAL '1 millisecond'), CLOCK_TIMESTAMP())
       ON CONFLICT (harness_id) DO UPDATE SET
         owner_id = EXCLUDED.owner_id,
         fencing_token = ${schema.tables.durableLeases}.fencing_token + 1,
         expires_at = EXCLUDED.expires_at,
         updated_at = CLOCK_TIMESTAMP()
       WHERE ${schema.tables.durableLeases}.expires_at <= CLOCK_TIMESTAMP()
       RETURNING fencing_token`,
      [harnessId, ownerId, leaseDurationMs],
    );
    const row = res.rows[0];
    if (row !== undefined) {
      return toSafeInt(row.fencing_token, "durable_leases.fencing_token");
    }
    if (Date.now() >= deadline) {
      throw new PostgresStorageLocked(schema.schemaName, harnessId);
    }
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Horizontally scalable PostgreSQL implementation of `@earendil-works/pi-durable`'s `Storage` contract.
 *
 * - Multiple sessions (`harnessId`) share one set of tables in a single PostgreSQL schema and can execute
 *   in parallel across arbitrary stateless server replicas.
 * - Single-writer fencing per `harnessId` uses `durable_leases` with server-side TTL expiry and a monotonic
 *   `fencing_token` verified atomically inside every `commit()` transaction — holding zero idle connections.
 * - Document materialization runs inside a `REPEATABLE READ READ ONLY` snapshot.
 */
export class PostgresStorage implements Storage {
  readonly #driver: PgDriver;
  readonly #schema: PgSchema;
  readonly #harnessId: string;
  readonly #ownerId: string;
  readonly #fencingToken: number | undefined;
  readonly #leaseDurationMs: number;
  readonly #readOnly: boolean;
  readonly #notifyChannel: string | undefined;

  #renewTimer: ReturnType<typeof setInterval> | undefined;
  #renewInFlight = false;
  #leaseLost = false;
  #nextId: number;
  #closed = false;
  #closing: Promise<void> | undefined;
  #inFlight = 0;
  #drained: (() => void) | undefined;

  private constructor(
    driver: PgDriver,
    schema: PgSchema,
    harnessId: string,
    ownerId: string,
    fencingToken: number | undefined,
    leaseDurationMs: number,
    leaseRenewIntervalMs: number,
    nextId: number,
    readOnly: boolean,
    notifyChannel: string | undefined,
  ) {
    this.#driver = driver;
    this.#schema = schema;
    this.#harnessId = harnessId;
    this.#ownerId = ownerId;
    this.#fencingToken = fencingToken;
    this.#leaseDurationMs = leaseDurationMs;
    this.#nextId = nextId;
    this.#readOnly = readOnly;
    this.#notifyChannel = notifyChannel;

    if (!readOnly && fencingToken !== undefined && leaseRenewIntervalMs > 0) {
      this.#renewTimer = setInterval(() => {
        void this.#renewLease();
      }, leaseRenewIntervalMs);
      this.#renewTimer.unref?.();
    }
  }

  /** The `harness_id` partition managed by this storage instance. */
  get harnessId(): string {
    return this.#harnessId;
  }

  /** Unique writer owner identifier (`undefined` in `readOnly` mode). */
  get ownerId(): string | undefined {
    return this.#readOnly ? undefined : this.#ownerId;
  }

  /** Monotonic fencing token acquired for this writer lease (`undefined` in `readOnly` mode). */
  get fencingToken(): number | undefined {
    return this.#fencingToken;
  }

  /** Opens and (unless `readOnly`) acquires the `harnessId` writer lease over a `PgDriver`. */
  static async open(
    driver: PgDriver,
    options: PostgresStorageOptions = {},
  ): Promise<PostgresStorage> {
    const schema = createPgSchema(options);
    const harnessId = options.harnessId ?? DEFAULT_HARNESS_ID;
    if (harnessId.trim().length === 0) {
      throw new Error("PostgresStorage harnessId must be a non-empty string");
    }

    const readOnly = options.readOnly ?? false;
    const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    if (!Number.isFinite(leaseDurationMs) || leaseDurationMs < 50) {
      throw new Error("PostgresStorage leaseDurationMs must be at least 50ms");
    }
    const leaseRenewIntervalMs =
      options.leaseRenewIntervalMs ?? Math.max(25, Math.floor(leaseDurationMs / 3));
    if (!Number.isFinite(leaseRenewIntervalMs) || leaseRenewIntervalMs < 0) {
      throw new Error("PostgresStorage leaseRenewIntervalMs must be >= 0");
    }

    const lockTimeoutMs = options.lockTimeoutMs ?? 0;
    // The UUID suffix keeps `owner_id` unique per open(); the fencing checks in commit(), renewal and
    // release rely on it to reject stale instances even if `fencing_token` is ever reused.
    const instanceUuid = randomUUID();
    const ownerId = options.ownerId ? `${options.ownerId}:${instanceUuid}` : instanceUuid;
    let fencingToken: number | undefined;

    try {
      if (!readOnly) {
        if (options.autoMigrate ?? true) {
          await applyPgMigrations(driver, schema, { migrationsDir: options.migrationsDir });
        }
        fencingToken = await acquireHarnessLease(
          driver.reader,
          schema,
          harnessId,
          ownerId,
          leaseDurationMs,
          lockTimeoutMs,
        );
        await driver.reader.query(
          `INSERT INTO ${schema.tables.durableMetadata} (harness_id, next_id, next_seq)
           VALUES ($1, 2, 1)
           ON CONFLICT (harness_id) DO NOTHING`,
          [harnessId],
        );
      }

      const metaRes = await driver.reader.query<{ next_id: unknown; next_seq: unknown }>(
        `SELECT next_id, next_seq FROM ${schema.tables.durableMetadata} WHERE harness_id = $1`,
        [harnessId],
      );
      const metadata = metaRes.rows[0];
      if (metadata === undefined && !readOnly) {
        throw new Error(`Durable PostgreSQL metadata is missing for harness "${harnessId}"`);
      }

      const maxRes = await driver.reader.query<{ max_id: unknown }>(
        `SELECT COALESCE(MAX(id), 1) AS max_id FROM ${schema.tables.recordIds} WHERE harness_id = $1`,
        [harnessId],
      );
      const maxId = toSafeInt(maxRes.rows[0]?.max_id ?? 1, "record_ids.max_id");
      const storedNextId = metadata === undefined ? 2 : toNextIdCounter(metadata.next_id, "next_id");
      const nextId = Math.max(storedNextId, maxId + 1);

      return new PostgresStorage(
        driver,
        schema,
        harnessId,
        ownerId,
        fencingToken,
        leaseDurationMs,
        leaseRenewIntervalMs,
        nextId,
        readOnly,
        options.notify?.channel,
      );
    } catch (error) {
      if (fencingToken !== undefined) {
        try {
          await releaseHarnessLease(driver.reader, schema, harnessId, ownerId, fencingToken);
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
    if (this.#readOnly || this.#fencingToken === undefined) {
      throw new PostgresStorageReadOnlyError();
    }
    if (this.#leaseLost) {
      throw new PostgresStorageLeaseLostError(
        this.#schema.schemaName,
        this.#harnessId,
        this.#fencingToken,
      );
    }
    const fencingToken = this.#fencingToken;

    return this.#trackOperation(async () => {
      const seqs: Seq[] = [];
      let refused: { error: unknown } | undefined;
      let candidateNextId = this.#nextId;

      await this.#driver.writeTransaction(async (tx) => {
        // Step 1: Atomically lock the lease row, verify owner + generation, and extend expiry.
        const leaseRes = await tx.query<{ fencing_token: unknown }>(
          `UPDATE ${this.#schema.tables.durableLeases}
           SET expires_at = CLOCK_TIMESTAMP() + ($3::bigint * INTERVAL '1 millisecond'),
               updated_at = CLOCK_TIMESTAMP()
           WHERE harness_id = $1 AND fencing_token = $2 AND owner_id = $4
           RETURNING fencing_token`,
          [this.#harnessId, fencingToken, this.#leaseDurationMs, this.#ownerId],
        );
        if (leaseRes.rows.length === 0) {
          this.#markLeaseLost();
          throw new PostgresStorageLeaseLostError(
            this.#schema.schemaName,
            this.#harnessId,
            fencingToken,
          );
        }

        // Step 2: Read metadata watermarks for this harness.
        const metaRes = await tx.query<{ next_id: unknown; next_seq: unknown }>(
          `SELECT next_id, next_seq FROM ${this.#schema.tables.durableMetadata}
           WHERE harness_id = $1 FOR UPDATE`,
          [this.#harnessId],
        );
        const metadata = metaRes.rows[0];
        if (metadata === undefined) {
          throw new Error(`Durable PostgreSQL metadata is missing for harness "${this.#harnessId}"`);
        }
        const storedNextId = toNextIdCounter(metadata.next_id, "next_id");
        let nextSeq = toSafeInt(metadata.next_seq, "next_seq");

        // Step 3: Batch validation & bulk upserts scoped to harnessId.
        const state = await CommitState.read(tx, this.#schema.tables, this.#harnessId, batches);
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

        await pending.flush(tx, this.#schema.tables, this.#harnessId);
        if (seqs.length > 0) {
          await tx.query(
            `UPDATE ${this.#schema.tables.durableMetadata}
             SET next_id = $2, next_seq = $3
             WHERE harness_id = $1`,
            [this.#harnessId, Math.max(storedNextId, candidateNextId), nextSeq],
          );
          if (this.#notifyChannel !== undefined) {
            const payload = JSON.stringify({
              schema: this.#schema.schemaName,
              harnessId: this.#harnessId,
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
      const scan = scanSql(start, 2);
      const clauses = ["harness_id = $1", scan.clause];
      const params: unknown[] = [this.#harnessId, scan.param];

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
        `SELECT record FROM ${this.#schema.tables.tasks} WHERE harness_id = $1 AND id = $2`,
        [this.#harnessId, id],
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
      const scan = scanSql(start, 2);
      const clauses = ["harness_id = $1", scan.clause];
      const params: unknown[] = [this.#harnessId, scan.param];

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
        `SELECT record FROM ${this.#schema.tables.submissions} WHERE harness_id = $1 AND id = $2`,
        [this.#harnessId, id],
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
      const scan = scanSql(start, 2);
      const clauses = ["harness_id = $1", scan.clause];
      const params: unknown[] = [this.#harnessId, scan.param];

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
         WHERE harness_id = $1 AND conversation_id = $2 AND request_id = $3
         LIMIT 1`,
        [this.#harnessId, conversationId, requestId],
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
             WHERE harness_id = $1 AND kind = $2 AND scope_kind = $3 AND owner_id = $4
               AND family = $5 AND key_value = $6
               AND retired_at IS NULL
             ORDER BY created_at DESC LIMIT 1`
          : `SELECT record FROM ${this.#schema.tables.documents}
             WHERE harness_id = $1 AND kind = $2 AND scope_kind = $3 AND owner_id = $4
               AND family = $5 AND key_value = $6
               AND created_at <= $7 AND (retired_at IS NULL OR retired_at > $8)
             ORDER BY created_at DESC LIMIT 1`;
      const params: unknown[] = [
        this.#harnessId,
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
      const clauses = ["harness_id = $1", "scope_kind = $2", "owner_id = $3", "id > $4"];
      const params: unknown[] = [
        this.#harnessId,
        scope.scopeKind,
        scope.ownerId,
        cursorId(cursor) ?? -1,
      ];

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
      this.#stopRenewTimer();
      this.#closing = this.#closeInternal();
    }
    return this.#closing;
  }

  #stopRenewTimer(): void {
    if (this.#renewTimer !== undefined) {
      clearInterval(this.#renewTimer);
      this.#renewTimer = undefined;
    }
  }

  #markLeaseLost(): void {
    this.#leaseLost = true;
    this.#stopRenewTimer();
  }

  async #renewLease(): Promise<void> {
    if (this.#closed || this.#leaseLost || this.#renewInFlight || this.#fencingToken === undefined) {
      return;
    }
    this.#renewInFlight = true;
    try {
      const res = await this.#driver.reader.query<{ fencing_token: unknown }>(
        `UPDATE ${this.#schema.tables.durableLeases}
         SET expires_at = CLOCK_TIMESTAMP() + ($3::bigint * INTERVAL '1 millisecond'),
             updated_at = CLOCK_TIMESTAMP()
         WHERE harness_id = $1 AND fencing_token = $2 AND owner_id = $4
         RETURNING fencing_token`,
        [this.#harnessId, this.#fencingToken, this.#leaseDurationMs, this.#ownerId],
      );
      if (res.rows.length === 0) {
        this.#markLeaseLost();
      }
    } catch {
      // Transient connection errors are tolerated; next heartbeat or commit() will re-verify fencing_token.
    } finally {
      this.#renewInFlight = false;
    }
  }

  async #closeInternal(): Promise<void> {
    if (this.#inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.#drained = resolve;
      });
    }
    if (this.#fencingToken !== undefined && !this.#leaseLost) {
      try {
        await releaseHarnessLease(
          this.#driver.reader,
          this.#schema,
          this.#harnessId,
          this.#ownerId,
          this.#fencingToken,
        );
      } catch {
        // Ignore lease cleanup error during close; TTL expiry acts as fallback.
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
    await pending.flush(tx, this.#schema.tables, this.#harnessId);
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
      `SELECT record FROM ${this.#schema.tables.documents} WHERE harness_id = $1 AND id = $2`,
      [this.#harnessId, id],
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
       WHERE harness_id = $1 AND document_id = $2 AND kind = 'base' AND seq <= $3
       ORDER BY seq DESC LIMIT 1`,
      [this.#harnessId, id, upper],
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
       WHERE harness_id = $1 AND document_id = $2 AND seq > $3 AND seq <= $4
       ORDER BY seq ASC`,
      [this.#harnessId, id, baseSeq, upper],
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
      `SELECT record FROM ${this.#schema.tables.conversations} WHERE harness_id = $1 AND id = $2`,
      [this.#harnessId, id],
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
      `SELECT record, commit_seq FROM ${this.#schema.tables.entries} WHERE harness_id = $1 AND id = $2`,
      [this.#harnessId, id],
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
               WHERE harness_id = $1 AND conversation_id = $2 AND head IS NOT NULL
               ORDER BY id DESC LIMIT 1`,
              [this.#harnessId, conversation.id],
            )
          : await this.#driver.reader.query<{ record: unknown }>(
              `SELECT record FROM ${this.#schema.tables.entries}
               WHERE harness_id = $1 AND conversation_id = $2 AND head IS NOT NULL AND id <= $3
               ORDER BY id DESC LIMIT 1`,
              [this.#harnessId, conversation.id, upper],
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
      const clauses = ["harness_id = $1", "conversation_id = $2"];
      const params: unknown[] = [this.#harnessId, conversation.id];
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
      const clauses = ["harness_id = $1", "conversation_id = $2"];
      const params: unknown[] = [this.#harnessId, segment.conversationId];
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
