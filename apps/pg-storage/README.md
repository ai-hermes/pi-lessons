# `@pi-durable/pg-storage`

PostgreSQL `Storage` backend for [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) (`1.8.0`).

Implements the full upstream `Storage` contract and passes the official `@earendil-works/pi-durable/testing` conformance suite on both **PGlite** (in-process WASM PostgreSQL) and **real PostgreSQL 17**.

## Features

- **Drop-in `Storage` backend** for `Harness.open(storage, ...)`
- **9-table PostgreSQL schema** (`durable_schema`, `durable_metadata`, `record_ids`, `conversations`, `entries`, `tasks`, `submissions`, `documents`, `document_revisions`) with native `JSONB` and `BIGINT`
- **Single-writer fencing** via a PostgreSQL session advisory lock (`pg_try_advisory_lock`) held on a dedicated writer connection; if the connection dies, commits reject cleanly instead of writing unlocked
- **Optional `readOnly` mode** for viewers sharing the same database without acquiring the writer lock
- **Bulk atomic commits**: upfront state read (`ANY($1::bigint[])`) + in-memory batch validation + bulk `jsonb_to_recordset` upserts in a single PG transaction
- **Consistent document reads**: `document(id, at)` materializes base + Chord deltas inside a `REPEATABLE READ READ ONLY` snapshot
- **Multi-tenant isolation**: configurable `schema`
- **Optional `LISTEN`/`NOTIFY`**: pass `notify: { channel }` to broadcast commit sequence ranges to external subscribers

## Quick Start

```ts
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openPostgresStorage } from "@pi-durable/pg-storage";

const storage = await openPostgresStorage(process.env.DATABASE_URL!, {
  schema: "public",
  lockTimeoutMs: 5_000,
  notify: { channel: "pi_durable_commits" },
});

const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
```

You can also pass an existing `pg.Pool` via `fromPgPool(pool, { ownsPool: false })` or an in-process `PGlite` via `openPGliteStorage(db)`.

## Schema & ER Diagram

初始化 SQL 位于 [`migrations/001_init.sql`](./migrations/001_init.sql)。默认在 `open()` 时自动执行迁移；如需在部署阶段通过 `psql` 或外部迁移工具统一初始化，可传入 `{ autoMigrate: false }`。

> 表间不设物理外键约束，所有关联均为逻辑引用，以支持乱序批量原子提交。

```mermaid
erDiagram
    durable_schema {
        integer version PK
        timestamptz applied_at
    }

    durable_metadata {
        smallint singleton PK "恒为 1（单行表）"
        bigint next_id "全局 ID 水位，初始 2"
        bigint next_seq "全局 commit_seq 水位"
    }

    record_ids {
        bigint id PK "全局唯一 ID 命名空间"
        text record_type "conversation|entry|task|submission|document"
    }

    conversations {
        bigint id PK "根会话固定为 1"
        bigint owner_conversation_id "父会话 ID（可空）"
        bigint owner_task_id "父任务 ID（可空）"
        jsonb record
    }

    entries {
        bigint id PK
        bigint conversation_id
        bigint head "fork 祖先链指针（可空）"
        bigint commit_seq
        jsonb record
    }

    tasks {
        bigint id PK
        bigint conversation_id
        text kind
        text status "pending|running|waiting|sleeping|completing|terminal"
        boolean abort_requested
        boolean background
        jsonb record
    }

    submissions {
        bigint id PK
        bigint conversation_id
        text request_id "幂等键（可空）"
        text status "queued|placed|done|unanswered"
        jsonb record
    }

    documents {
        bigint id PK
        text kind
        smallint family "0=单例 1=带key"
        text key_value
        text scope_kind "session|conversation|task"
        bigint owner_id "session=0 或会话/任务ID"
        bigint created_at "创建 commit_seq"
        bigint retired_at "退役 commit_seq（可空）"
        jsonb record
    }

    document_revisions {
        bigint document_id PK
        bigint seq PK "commit_seq"
        text kind "base|delta"
        integer version
        jsonb content "快照或 Chord Op[]"
    }

    record_ids ||--o| conversations : "分配全局 id"
    record_ids ||--o| entries : "分配全局 id"
    record_ids ||--o| tasks : "分配全局 id"
    record_ids ||--o| submissions : "分配全局 id"
    record_ids ||--o| documents : "分配全局 id"

    conversations ||--o{ conversations : "owner_conversation_id"
    tasks ||--o{ conversations : "owner_task_id"

    conversations ||--o{ entries : "conversation_id"
    entries ||--o{ entries : "head (fork)"

    conversations ||--o{ tasks : "conversation_id"
    conversations ||--o{ submissions : "conversation_id"

    conversations ||--o{ documents : "scope=conversation, owner_id"
    tasks ||--o{ documents : "scope=task, owner_id"
    documents ||--o{ document_revisions : "document_id"
```

## Development & Testing

```bash
pnpm install
pnpm typecheck
pnpm build

# 1. Run official conformance suite + PG-specific + Harness E2E tests on PGlite
pnpm test

# 2. Run official conformance suite + real PG concurrency/fencing/NOTIFY tests via Kiri/Docker
~/.kiri/bin/docker compose up -d --wait
DATABASE_URL=postgres://pi:pi@localhost:55432/pi_durable pnpm test:pg
~/.kiri/bin/docker compose down
```

### Inspecting Tables in `psql`

```bash
DATABASE_URL=postgres://pi:pi@localhost:55432/pi_durable pnpm demo
~/.kiri/bin/docker exec -it pi-durable-pg-storage psql -U pi -d pi_durable
```

```sql
SELECT id, record_type FROM record_ids ORDER BY id;
SELECT id, conversation_id, commit_seq, record->>'kind' AS kind FROM entries ORDER BY id;
SELECT id, kind, status, abort_requested FROM tasks ORDER BY id;
SELECT d.id, d.kind, d.scope_kind, r.seq, r.kind AS rev_kind FROM documents d
  JOIN document_revisions r ON r.document_id = d.id ORDER BY d.id, r.seq;
```
