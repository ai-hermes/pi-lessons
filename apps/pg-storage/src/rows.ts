import type { DocumentAddress, DocumentRecord } from "@earendil-works/pi-durable";

const EXHAUSTED_NEXT_ID = Number.MAX_SAFE_INTEGER + 1;

/** Converts a PostgreSQL BIGINT / INTEGER result (string, number, or bigint) to a safe JS number. */
export function toSafeInt(value: unknown, label = "integer"): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`PostgreSQL ${label} value is not a safe JS integer: ${String(value)}`);
  }
  return n;
}

/** Converts `durable_metadata.next_id` (which may reach `MAX_SAFE_INTEGER + 1` once exhausted) to a JS number. */
export function toNextIdCounter(value: unknown, label = "next_id"): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (Number.isSafeInteger(n) || n === EXHAUSTED_NEXT_ID) {
    return n;
  }
  throw new Error(`PostgreSQL ${label} value is out of range: ${String(value)}`);
}

/** Decodes a JSONB column value (pg/PGlite return parsed objects, but handle strings defensively). */
export function decodeJsonb<T>(value: unknown): T {
  if (typeof value === "string") {
    return JSON.parse(value) as T;
  }
  return value as T;
}

export interface ScopeColumns {
  readonly scopeKind: "session" | "conversation" | "task";
  readonly ownerId: number;
}

export function scopeColumns(scope: DocumentRecord["scope"]): ScopeColumns {
  switch (scope.kind) {
    case "session":
      return { scopeKind: "session", ownerId: 0 };
    case "conversation":
      return { scopeKind: "conversation", ownerId: scope.conversationId };
    case "task":
      return { scopeKind: "task", ownerId: scope.taskId };
  }
}

export interface AddressParts extends ScopeColumns {
  readonly kind: string;
  readonly family: 0 | 1;
  readonly keyValue: string;
}

export function addressParts(address: DocumentAddress): AddressParts {
  const scope = scopeColumns(address.scope);
  return {
    kind: address.kind,
    ...scope,
    family: address.key === undefined ? 0 : 1,
    keyValue: address.key ?? "",
  };
}

export function addressColumnsKey(
  kind: string,
  scopeKind: string,
  ownerId: number,
  family: number,
  keyValue: string,
): string {
  return JSON.stringify([kind, scopeKind, ownerId, family, keyValue]);
}

export function addressKey(address: DocumentAddress): string {
  const parts = addressParts(address);
  return addressColumnsKey(
    parts.kind,
    parts.scopeKind,
    parts.ownerId,
    parts.family,
    parts.keyValue,
  );
}

/** Whether a document keeps only its current state (revisions pruned on new base / retirement). */
export function isCurrentOnly(record: DocumentRecord): boolean {
  return record.scope.kind !== "conversation" || record.history === "latest";
}

export interface DocumentRowObject {
  readonly id: number;
  readonly kind: string;
  readonly family: 0 | 1;
  readonly key_value: string;
  readonly scope_kind: "session" | "conversation" | "task";
  readonly owner_id: number;
  readonly created_at: number;
  readonly retired_at: number | null;
  readonly record: DocumentRecord;
}

export function documentRowObject(record: DocumentRecord): DocumentRowObject {
  const parts = addressParts(record);
  return {
    id: record.id,
    kind: parts.kind,
    family: parts.family,
    key_value: parts.keyValue,
    scope_kind: parts.scopeKind,
    owner_id: parts.ownerId,
    created_at: record.createdAt,
    retired_at: record.retiredAt ?? null,
    record,
  };
}
