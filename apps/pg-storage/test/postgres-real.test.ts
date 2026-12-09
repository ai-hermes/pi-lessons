import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type EntryId,
} from "@earendil-works/pi-durable";
import { commitWrites, registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPgSchema,
  openPostgresStorage,
  PostgresStorageLocked,
  quoteIdent,
} from "../src/index";

const DATABASE_URL = process.env.DATABASE_URL;
const ctx = BACKGROUND_CONTEXT;

function randomSchema(prefix = "pi_test"): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

async function dropSchema(pool: Pool, schema: string): Promise<void> {
  await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
}

if (DATABASE_URL) {
  const adminPool = new Pool({ connectionString: DATABASE_URL });
  adminPool.on("error", () => {});

  registerStorageConformance(
    { describe, expect, it },
    "PostgresStorage (Real PostgreSQL)",
    async (use) => {
      const schema = randomSchema("pi_conf");
      const storage = await openPostgresStorage(DATABASE_URL, { schema });
      try {
        await use(storage);
      } finally {
        try {
          await storage.close(ctx);
        } catch {
          // Test case may have already closed storage.
        }
        await dropSchema(adminPool, schema);
      }
    },
  );

  describe("PostgresStorage (Real PostgreSQL concurrency, fencing & NOTIFY)", () => {
    beforeAll(async () => {
      await adminPool.query("SELECT 1");
    });

    afterAll(async () => {
      await adminPool.end();
    });

    it("enforces single-writer advisory lock and supports lockTimeoutMs handoff", async () => {
      const schema = randomSchema("pi_lock");
      const s1 = await openPostgresStorage(DATABASE_URL, { schema });
      try {
        // Immediate fail when lock is held
        await expect(openPostgresStorage(DATABASE_URL, { schema })).rejects.toThrow(
          PostgresStorageLocked,
        );

        // Waiting writer succeeds once s1 closes
        const closeTimer = setTimeout(() => {
          void s1.close(ctx);
        }, 120);
        try {
          const s2 = await openPostgresStorage(DATABASE_URL, { schema, lockTimeoutMs: 3000 });
          try {
            await commitWrites(s2, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
            expect(await s2.conversation(ROOT_CONVERSATION_ID, ctx)).toBeDefined();
          } finally {
            await s2.close(ctx);
          }
        } finally {
          clearTimeout(closeTimer);
        }
      } finally {
        await s1.close(ctx);
        await dropSchema(adminPool, schema);
      }
    });

    it("allows readOnly readers alongside an active writer across connections", async () => {
      const schema = randomSchema("pi_ro");
      const writer = await openPostgresStorage(DATABASE_URL, { schema });
      const reader = await openPostgresStorage(DATABASE_URL, { schema, readOnly: true });
      try {
        await commitWrites(
          writer,
          [
            { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
            {
              type: "entry",
              value: {
                id: 2 as EntryId,
                conversationId: ROOT_CONVERSATION_ID,
                kind: "test.msg",
                data: { text: "cross-connection" },
              },
            },
          ],
          ctx,
        );

        const got = await reader.entry(2 as EntryId, ctx);
        expect(got?.entry.data).toEqual({ text: "cross-connection" });
      } finally {
        await reader.close(ctx);
        await writer.close(ctx);
        await dropSchema(adminPool, schema);
      }
    });

    it("fences writes when the writer backend is terminated (pg_terminate_backend)", async () => {
      const schema = randomSchema("pi_fence");
      const pgSchema = createPgSchema({ schema });
      const [k1, k2] = pgSchema.lockKey;

      const s1 = await openPostgresStorage(DATABASE_URL, { schema });
      try {
        await commitWrites(s1, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);

        // Locate the backend PID holding our session advisory lock
        const pidRes = await adminPool.query<{ pid: number }>(
          `SELECT pid FROM pg_locks
           WHERE locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid AND granted`,
          [k1 >>> 0, k2 >>> 0],
        );
        expect(pidRes.rows.length).toBeGreaterThanOrEqual(1);
        const writerPid = pidRes.rows[0]!.pid;

        // Terminate the writer's PG backend
        await adminPool.query("SELECT pg_terminate_backend($1)", [writerPid]);
        await new Promise((r) => setTimeout(r, 80));

        // Subsequent commit on s1 MUST reject rather than silently acquiring a new unlocked connection
        await expect(
          s1.commit(
            [[{ type: "conversation", value: { id: 10 as ConversationId } }]],
            () => {},
            ctx,
          ),
        ).rejects.toThrow();

        // A new writer can immediately take over because the terminated backend released the lock
        const s2 = await openPostgresStorage(DATABASE_URL, { schema });
        try {
          await commitWrites(s2, [{ type: "conversation", value: { id: 10 as ConversationId } }], ctx);
          expect(await s2.conversation(10 as ConversationId, ctx)).toBeDefined();
        } finally {
          await s2.close(ctx);
        }
      } finally {
        await s1.close(ctx);
        await dropSchema(adminPool, schema);
      }
    });

    it("delivers LISTEN/NOTIFY commit events across connections", async () => {
      const schema = randomSchema("pi_notify");
      const channel = `ch_${randomBytes(4).toString("hex")}`;
      const listener = new Client({ connectionString: DATABASE_URL });
      await listener.connect();
      const notifications: string[] = [];
      listener.on("notification", (msg) => {
        if (msg.channel === channel && msg.payload) {
          notifications.push(msg.payload);
        }
      });
      await listener.query(`LISTEN ${quoteIdent(channel)}`);

      const writer = await openPostgresStorage(DATABASE_URL, {
        schema,
        notify: { channel },
      });
      try {
        await commitWrites(writer, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
        // Wait briefly for async NOTIFY delivery
        const deadline = Date.now() + 2000;
        while (notifications.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(notifications).toHaveLength(1);
        expect(JSON.parse(notifications[0]!)).toMatchObject({
          schema,
          prefix: "",
          seqFrom: 1,
          seqTo: 1,
          count: 1,
        });
      } finally {
        await writer.close(ctx);
        await listener.end();
        await dropSchema(adminPool, schema);
      }
    });
  });
} else {
  describe.skip("PostgresStorage (Real PostgreSQL — set DATABASE_URL to run)", () => {
    it("skipped without DATABASE_URL", () => {});
  });
}
