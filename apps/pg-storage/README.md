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
- **Multi-tenant isolation**: configurable `schema` and table `prefix`
- **Optional `LISTEN`/`NOTIFY`**: pass `notify: { channel }` to broadcast commit sequence ranges to external subscribers

## Quick Start

```ts
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openPostgresStorage } from "@pi-durable/pg-storage";

const storage = await openPostgresStorage(process.env.DATABASE_URL!, {
  schema: "public",
  prefix: "pi_",
  lockTimeoutMs: 5_000,
  notify: { channel: "pi_durable_commits" },
});

const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
```

You can also pass an existing `pg.Pool` via `fromPgPool(pool, { ownsPool: false })` or an in-process `PGlite` via `openPGliteStorage(db)`.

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
