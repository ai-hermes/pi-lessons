import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationRecord,
  DocumentContent,
  DocumentCopySource,
  DocumentCreate,
  DocumentId,
  DocumentRecord,
  EntryRecord,
  Seq,
  StorageWrite,
  SubmissionRecord,
  TaskRecord,
} from "@earendil-works/pi-durable";
import type { PgExecutor } from "./executor";
import {
  addressColumnsKey,
  addressKey,
  addressParts,
  decodeJsonb,
  documentRowObject,
  isCurrentOnly,
  toSafeInt,
  type AddressParts,
  type DocumentRowObject,
} from "./rows";
import type { PgTableKey } from "./schema";

export type ClaimTable = "conversation" | "entry" | "task" | "submission" | "document";

export interface IdClaim {
  readonly id: number;
  readonly table: ClaimTable;
}

export interface DocumentAction {
  create?: DocumentCreate;
  content?: DocumentContent;
  copy?: DocumentCopySource;
  retire: boolean;
}

/** The record ID a write claims and its table, if it claims one. */
export function claimOf(write: StorageWrite): IdClaim | undefined {
  switch (write.type) {
    case "conversation":
    case "entry":
    case "task":
    case "submission":
      return { id: write.value.id, table: write.type };
    case "document.create":
    case "document.copy":
      return { id: write.record.id, table: "document" };
    case "document.change":
    case "document.retire":
      return undefined;
  }
}

/** One batch's writes per document; throws when a document gets two content commands or two retirements. */
export function prepareDocumentActions(
  writes: readonly StorageWrite[],
): Map<DocumentId, DocumentAction> {
  const actions = new Map<DocumentId, DocumentAction>();
  for (const write of writes) {
    if (
      write.type !== "document.create" &&
      write.type !== "document.copy" &&
      write.type !== "document.change" &&
      write.type !== "document.retire"
    ) {
      continue;
    }
    const id =
      write.type === "document.create" || write.type === "document.copy"
        ? write.record.id
        : write.id;
    let action = actions.get(id);
    if (action === undefined) {
      action = { retire: false };
      actions.set(id, action);
    }
    switch (write.type) {
      case "document.create":
        if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.create = write.record;
        action.content = write.content;
        break;
      case "document.copy":
        if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.create = write.record;
        action.copy = write.source;
        break;
      case "document.change":
        if (action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.content = write.content;
        break;
      case "document.retire":
        if (action.retire) {
          throw new Error(`Document ${id} is retired more than once`);
        }
        action.retire = true;
        break;
    }
  }
  return actions;
}

/**
 * Stored state read up front for all batches in one `commit()` call, then advanced in memory
 * by each accepted batch so checks run without per-write round trips or savepoints.
 */
export class CommitState {
  #recordIds: Map<number, ClaimTable>;
  #documents: Map<DocumentId, DocumentRecord>;
  #versions: Map<DocumentId, number>;
  #current: Map<string, DocumentId | undefined>;

  constructor(
    recordIds: Map<number, ClaimTable>,
    documents: Map<DocumentId, DocumentRecord>,
    versions: Map<DocumentId, number>,
    current: Map<string, DocumentId | undefined>,
  ) {
    this.#recordIds = recordIds;
    this.#documents = documents;
    this.#versions = versions;
    this.#current = current;
  }

  static async read(
    executor: PgExecutor,
    tables: Record<PgTableKey, string>,
    harnessId: string,
    batches: readonly (readonly StorageWrite[])[],
  ): Promise<CommitState> {
    const ids = new Set<number>();
    const documentIds = new Set<DocumentId>();
    const deltaIds = new Set<DocumentId>();
    const addresses = new Map<string, AddressParts>();

    for (const writes of batches) {
      for (const write of writes) {
        const claim = claimOf(write);
        if (claim !== undefined) ids.add(claim.id);
        switch (write.type) {
          case "document.create":
          case "document.copy":
            documentIds.add(write.record.id);
            addresses.set(addressKey(write.record), addressParts(write.record));
            break;
          case "document.change":
            documentIds.add(write.id);
            if (write.content.kind === "delta") deltaIds.add(write.id);
            break;
          case "document.retire":
            documentIds.add(write.id);
            break;
          default:
            break;
        }
      }
    }

    const recordIds = new Map<number, ClaimTable>();
    if (ids.size > 0) {
      const res = await executor.query<{ id: unknown; record_type: ClaimTable }>(
        `SELECT id, record_type FROM ${tables.recordIds}
         WHERE harness_id = $1 AND id = ANY($2::bigint[])`,
        [harnessId, [...ids]],
      );
      for (const row of res.rows) {
        recordIds.set(toSafeInt(row.id, "record_ids.id"), row.record_type);
      }
    }

    const documents = new Map<DocumentId, DocumentRecord>();
    if (documentIds.size > 0) {
      const res = await executor.query<{ record: unknown }>(
        `SELECT record FROM ${tables.documents}
         WHERE harness_id = $1 AND id = ANY($2::bigint[])`,
        [harnessId, [...documentIds]],
      );
      for (const row of res.rows) {
        const record = decodeJsonb<DocumentRecord>(row.record);
        documents.set(record.id, record);
      }
    }

    const versions = new Map<DocumentId, number>();
    if (deltaIds.size > 0) {
      const res = await executor.query<{ document_id: unknown; version: number | null }>(
        `SELECT r.id AS document_id, (
          SELECT version FROM ${tables.documentRevisions}
          WHERE harness_id = $1 AND document_id = r.id
          ORDER BY seq DESC LIMIT 1
        ) AS version
        FROM unnest($2::bigint[]) AS r(id)`,
        [harnessId, [...deltaIds]],
      );
      for (const row of res.rows) {
        if (row.version !== null) {
          versions.set(
            toSafeInt(row.document_id, "document_id") as DocumentId,
            Number(row.version),
          );
        }
      }
    }

    const current = await readCurrent(executor, tables, harnessId, addresses);
    return new CommitState(recordIds, documents, versions, current);
  }

  check(writes: readonly StorageWrite[], actions: Map<DocumentId, DocumentAction>): void {
    this.#checkIds(writes);
    this.#checkDocuments(actions);
  }

  apply(
    writes: readonly StorageWrite[],
    actions: Map<DocumentId, DocumentAction>,
    seq: Seq,
  ): void {
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim !== undefined) this.#recordIds.set(claim.id, claim.table);
    }
    for (const [id, action] of actions) {
      if (action.create !== undefined) {
        const record = {
          ...action.create,
          createdAt: seq,
          ...(action.retire ? { retiredAt: seq } : {}),
        } as DocumentRecord;
        this.#documents.set(id, record);
        if (!action.retire) {
          this.#current.set(addressKey(record), id);
        }
      } else if (action.retire) {
        const prev = this.#documents.get(id)!;
        const record = { ...prev, retiredAt: seq } as DocumentRecord;
        this.#documents.set(id, record);
        const key = addressKey(record);
        if (this.#current.get(key) === id) {
          this.#current.set(key, undefined);
        }
      }
      if (action.content !== undefined) {
        this.#versions.set(id, action.content.version);
      }
    }
  }

  document(id: DocumentId): DocumentRecord {
    return this.#documents.get(id)!;
  }

  #checkIds(writes: readonly StorageWrite[]): void {
    const claimed = new Map<number, ClaimTable>();
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim === undefined) continue;
      const { id, table } = claim;
      const existing = this.#recordIds.get(id);
      const earlier = claimed.get(id);
      if (table === "conversation" || table === "entry" || table === "document") {
        if (existing !== undefined) {
          throw new Error(`ID ${id} already belongs to ${existing}`);
        }
        if (earlier !== undefined) {
          throw new Error(`ID ${id} is written more than once`);
        }
      } else {
        if (existing !== undefined && existing !== table) {
          throw new Error(`ID ${id} already belongs to ${existing}`);
        }
        if (earlier !== undefined && earlier !== table) {
          throw new Error(`ID ${id} is written as two record types`);
        }
      }
      claimed.set(id, table);
    }
  }

  #checkDocuments(actions: Map<DocumentId, DocumentAction>): void {
    const liveCounts = new Map<string, number>();
    for (const [id, action] of actions) {
      if (action.copy !== undefined && actions.has(action.copy.id)) {
        throw new Error(`Document copy ${id} source is changed in the copy batch`);
      }
      const existing = this.#documents.get(id);
      if (action.create === undefined && existing === undefined) {
        throw new Error(`Unknown document: ${id}`);
      }
      if (action.create !== undefined && existing !== undefined) {
        throw new Error(`Document ${id} already exists`);
      }
      if (existing?.retiredAt !== undefined) {
        throw new Error(`Document ${id} is retired`);
      }
      if (action.content?.kind === "delta") {
        const previous = this.#versions.get(id);
        if (previous === undefined) {
          throw new Error(`Document ${id} delta has no base`);
        }
        if (previous !== action.content.version) {
          throw new Error(`Document ${id} version transition requires a base`);
        }
      }
      if (action.create === undefined && !action.retire) continue;
      const key = addressKey((action.create ?? existing)!);
      let live = liveCounts.get(key);
      if (live === undefined) {
        live = this.#current.get(key) === undefined ? 0 : 1;
      }
      if (action.retire && existing !== undefined) live--;
      if (action.create !== undefined && !action.retire) live++;
      liveCounts.set(key, live);
    }
    for (const live of liveCounts.values()) {
      if (live > 1) {
        throw new Error("Document address already has a current incarnation");
      }
    }
  }
}

async function readCurrent(
  executor: PgExecutor,
  tables: Record<PgTableKey, string>,
  harnessId: string,
  addresses: Map<string, AddressParts>,
): Promise<Map<string, DocumentId | undefined>> {
  const current = new Map<string, DocumentId | undefined>();
  for (const key of addresses.keys()) current.set(key, undefined);
  if (addresses.size === 0) return current;

  const payload = [...addresses.values()].map((p) => ({
    kind: p.kind,
    scope_kind: p.scopeKind,
    owner_id: p.ownerId,
    family: p.family,
    key_value: p.keyValue,
  }));

  const res = await executor.query<{
    id: unknown;
    kind: string;
    scope_kind: string;
    owner_id: unknown;
    family: number;
    key_value: string;
  }>(
    `SELECT d.id, d.kind, d.scope_kind, d.owner_id, d.family, d.key_value
     FROM jsonb_to_recordset($2::jsonb) AS a(
       kind text, scope_kind text, owner_id bigint, family smallint, key_value text
     )
     JOIN ${tables.documents} AS d
       ON d.harness_id = $1
       AND d.kind = a.kind
       AND d.scope_kind = a.scope_kind
       AND d.owner_id = a.owner_id
       AND d.family = a.family
       AND d.key_value = a.key_value
     WHERE d.retired_at IS NULL`,
    [harnessId, JSON.stringify(payload)],
  );

  for (const row of res.rows) {
    current.set(
      addressColumnsKey(
        row.kind,
        row.scope_kind,
        toSafeInt(row.owner_id, "documents.owner_id"),
        Number(row.family),
        row.key_value,
      ),
      toSafeInt(row.id, "documents.id") as DocumentId,
    );
  }
  return current;
}

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

interface ConversationRowObj {
  readonly id: number;
  readonly owner_conversation_id: number | null;
  readonly owner_task_id: number | null;
  readonly record: ConversationRecord;
}

interface EntryRowObj {
  readonly id: number;
  readonly conversation_id: number;
  readonly head: number | null;
  readonly commit_seq: number;
  readonly record: EntryRecord;
}

interface TaskRowObj {
  readonly id: number;
  readonly conversation_id: number;
  readonly kind: string;
  readonly status: string;
  readonly abort_requested: boolean;
  readonly background: boolean;
  readonly record: StoredTask;
}

interface SubmissionRowObj {
  readonly id: number;
  readonly conversation_id: number;
  readonly request_id: string | null;
  readonly status: string;
  readonly record: SubmissionRecord;
}

interface RevisionRowObj {
  readonly document_id: number;
  readonly seq: number;
  readonly kind: "base" | "delta";
  readonly version: number;
  readonly content: unknown;
}

/**
 * Accumulates net writes across accepted batches in a `commit()` call and flushes each table
 * in one bulk PostgreSQL `jsonb_to_recordset` statement scoped to `harnessId`.
 */
export class PendingWrites {
  #recordIds = new Map<number, ClaimTable>();
  #conversations: ConversationRowObj[] = [];
  #entries: EntryRowObj[] = [];
  #tasks = new Map<number, TaskRowObj>();
  #submissions = new Map<number, SubmissionRowObj>();
  #documents = new Map<DocumentId, DocumentRecord>();
  #cleared = new Set<DocumentId>();
  #revisions = new Map<DocumentId, RevisionRowObj[]>();

  add(
    writes: readonly StorageWrite[],
    actions: Map<DocumentId, DocumentAction>,
    seq: Seq,
    state: CommitState,
  ): void {
    for (const write of writes) this.#addWrite(write, seq);
    for (const [id, action] of actions) this.#addDocument(id, action, seq, state.document(id));
  }

  #addWrite(write: StorageWrite, seq: Seq): void {
    const claim = claimOf(write);
    if (claim !== undefined) this.#recordIds.set(claim.id, claim.table);
    switch (write.type) {
      case "conversation":
        this.#conversations.push({
          id: write.value.id,
          owner_conversation_id: write.value.owner?.conversationId ?? null,
          owner_task_id: write.value.owner?.taskId ?? null,
          record: write.value,
        });
        break;
      case "entry":
        this.#entries.push({
          id: write.value.id,
          conversation_id: write.value.conversationId,
          head: write.value.head ?? null,
          commit_seq: seq,
          record: write.value,
        });
        break;
      case "task":
        this.#tasks.set(write.value.id, {
          id: write.value.id,
          conversation_id: write.value.conversationId,
          kind: write.value.kind,
          status: write.value.state.status,
          abort_requested: Boolean(write.value.abortRequested),
          background: Boolean(write.value.background),
          record: write.value,
        });
        break;
      case "submission":
        this.#submissions.set(write.value.id, {
          id: write.value.id,
          conversation_id: write.value.conversationId,
          request_id: write.value.requestId ?? null,
          status: write.value.status,
          record: write.value,
        });
        break;
      default:
        break;
    }
  }

  #addDocument(
    id: DocumentId,
    action: DocumentAction,
    seq: Seq,
    record: DocumentRecord,
  ): void {
    if (action.create !== undefined || action.retire) {
      this.#documents.set(id, record);
    }
    const content = action.content;
    if (content !== undefined) {
      if (content.kind === "base" && isCurrentOnly(record)) {
        this.#clear(id);
      }
      let revisions = this.#revisions.get(id);
      if (revisions === undefined) {
        revisions = [];
        this.#revisions.set(id, revisions);
      }
      revisions.push({
        document_id: id,
        seq,
        kind: content.kind,
        version: content.version,
        content: content.kind === "base" ? content.value : content.ops,
      });
    }
    if (action.retire && isCurrentOnly(record)) {
      this.#clear(id);
    }
  }

  #clear(id: DocumentId): void {
    this.#cleared.add(id);
    this.#revisions.delete(id);
  }

  async flush(
    executor: PgExecutor,
    tables: Record<PgTableKey, string>,
    harnessId: string,
  ): Promise<void> {
    if (this.#recordIds.size > 0) {
      const rows = [...this.#recordIds].map(([id, record_type]) => ({ id, record_type }));
      await executor.query(
        `INSERT INTO ${tables.recordIds} (harness_id, id, record_type)
         SELECT $1, id, record_type
         FROM jsonb_to_recordset($2::jsonb) AS r(id bigint, record_type text)
         ON CONFLICT (harness_id, id) DO NOTHING`,
        [harnessId, JSON.stringify(rows)],
      );
    }

    if (this.#conversations.length > 0) {
      await executor.query(
        `INSERT INTO ${tables.conversations} (harness_id, id, owner_conversation_id, owner_task_id, record)
         SELECT $1, id, owner_conversation_id, owner_task_id, record
         FROM jsonb_to_recordset($2::jsonb)
           AS r(id bigint, owner_conversation_id bigint, owner_task_id bigint, record jsonb)`,
        [harnessId, JSON.stringify(this.#conversations)],
      );
    }

    if (this.#entries.length > 0) {
      await executor.query(
        `INSERT INTO ${tables.entries} (harness_id, id, conversation_id, head, commit_seq, record)
         SELECT $1, id, conversation_id, head, commit_seq, record
         FROM jsonb_to_recordset($2::jsonb)
           AS r(id bigint, conversation_id bigint, head bigint, commit_seq bigint, record jsonb)`,
        [harnessId, JSON.stringify(this.#entries)],
      );
    }

    if (this.#tasks.size > 0) {
      await executor.query(
        `INSERT INTO ${tables.tasks} (harness_id, id, conversation_id, kind, status, abort_requested, background, record)
         SELECT $1, id, conversation_id, kind, status, abort_requested, background, record
         FROM jsonb_to_recordset($2::jsonb)
           AS r(id bigint, conversation_id bigint, kind text, status text, abort_requested boolean, background boolean, record jsonb)
         ON CONFLICT (harness_id, id) DO UPDATE SET
           conversation_id = EXCLUDED.conversation_id,
           kind = EXCLUDED.kind,
           status = EXCLUDED.status,
           abort_requested = EXCLUDED.abort_requested,
           background = EXCLUDED.background,
           record = EXCLUDED.record`,
        [harnessId, JSON.stringify([...this.#tasks.values()])],
      );
    }

    if (this.#submissions.size > 0) {
      await executor.query(
        `INSERT INTO ${tables.submissions} (harness_id, id, conversation_id, request_id, status, record)
         SELECT $1, id, conversation_id, request_id, status, record
         FROM jsonb_to_recordset($2::jsonb)
           AS r(id bigint, conversation_id bigint, request_id text, status text, record jsonb)
         ON CONFLICT (harness_id, id) DO UPDATE SET
           conversation_id = EXCLUDED.conversation_id,
           request_id = EXCLUDED.request_id,
           status = EXCLUDED.status,
           record = EXCLUDED.record`,
        [harnessId, JSON.stringify([...this.#submissions.values()])],
      );
    }

    if (this.#documents.size > 0) {
      const docRows: DocumentRowObject[] = [...this.#documents.values()].map(documentRowObject);
      await executor.query(
        `INSERT INTO ${tables.documents}
           (harness_id, id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
         SELECT $1, id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record
         FROM jsonb_to_recordset($2::jsonb)
           AS r(id bigint, kind text, family smallint, key_value text, scope_kind text, owner_id bigint, created_at bigint, retired_at bigint, record jsonb)
         ON CONFLICT (harness_id, id) DO UPDATE SET
           retired_at = EXCLUDED.retired_at,
           record = EXCLUDED.record`,
        [harnessId, JSON.stringify(docRows)],
      );
    }

    if (this.#cleared.size > 0) {
      await executor.query(
        `DELETE FROM ${tables.documentRevisions}
         WHERE harness_id = $1 AND document_id = ANY($2::bigint[])`,
        [harnessId, [...this.#cleared]],
      );
    }

    if (this.#revisions.size > 0) {
      const revRows = [...this.#revisions.values()].flat();
      if (revRows.length > 0) {
        await executor.query(
          `INSERT INTO ${tables.documentRevisions} (harness_id, document_id, seq, kind, version, content)
           SELECT $1, document_id, seq, kind, version, content
           FROM jsonb_to_recordset($2::jsonb)
             AS r(document_id bigint, seq bigint, kind text, version integer, content jsonb)`,
          [harnessId, JSON.stringify(revRows)],
        );
      }
    }

    this.#recordIds.clear();
    this.#conversations.length = 0;
    this.#entries.length = 0;
    this.#tasks.clear();
    this.#submissions.clear();
    this.#documents.clear();
    this.#cleared.clear();
    this.#revisions.clear();
  }
}
