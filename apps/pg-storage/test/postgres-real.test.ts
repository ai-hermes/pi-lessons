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
  createPostgresStoragePool,
  openPostgresStorage,
  PostgresStorageLeaseLostError,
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
      const storage = await openPostgresStorage(DATABASE_URL, {
        schema,
        harnessId: `conf_${randomBytes(4).toString("hex")}`,
      });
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

  describe("PostgresStorage (Real PostgreSQL multi-replica concurrency, lease fencing & NOTIFY)", () => {
    beforeAll(async () => {
      await adminPool.query("SELECT 1");
    });

    afterAll(async () => {
      await adminPool.end();
    });

    it("runs multiple harnessIds in parallel on a shared pool while locking individual harnessIds", async () => {
      const schema = randomSchema("pi_pool");
      const pod1 = await createPostgresStoragePool(DATABASE_URL, { schema, ownerId: "pod-1" });
      const pod2 = await createPostgresStoragePool(DATABASE_URL, { schema, ownerId: "pod-2" });

      try {
        const [sessA, sessB] = await Promise.all([pod1.open("sess_a"), pod2.open("sess_b")]);
        // Same harnessId on pod2 rejects immediately while pod1 holds the lease
        await expect(pod2.open("sess_a")).rejects.toThrow(PostgresStorageLocked);

        await Promise.all([
          commitWrites(sessA, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx),
          commitWrites(sessB, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx),
        ]);

        // Waiting handoff on sess_a once pod1 closes
        const closeTimer = setTimeout(() => {
          void sessA.close(ctx);
        }, 100);
        try {
          const sessAOnPod2 = await pod2.open("sess_a", { lockTimeoutMs: 3_000 });
          expect(await sessAOnPod2.conversation(ROOT_CONVERSATION_ID, ctx)).toBeDefined();
          await sessAOnPod2.close(ctx);
        } finally {
          clearTimeout(closeTimer);
        }

        await sessB.close(ctx);
      } finally {
        await Promise.all([pod1.close(), pod2.close()]);
        await dropSchema(adminPool, schema);
      }
    });

    it("allows readOnly readers alongside an active writer across connections", async () => {
      const schema = randomSchema("pi_ro");
      const writer = await openPostgresStorage(DATABASE_URL, { schema, harnessId: "sess_1" });
      const reader = await openPostgresStorage(DATABASE_URL, {
        schema,
        harnessId: "sess_1",
        readOnly: true,
      });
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

    it("takes over expired lease and fences zombie replica commits via fencing_token", async () => {
      const schema = randomSchema("pi_fence");
      const zombie = await openPostgresStorage(DATABASE_URL, {
        schema,
        harnessId: "sess_fence",
        leaseDurationMs: 150,
        leaseRenewIntervalMs: 0,
      });
      try {
        await commitWrites(
          zombie,
          [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
          ctx,
        );
        await new Promise((r) => setTimeout(r, 200));

        const healthy = await openPostgresStorage(DATABASE_URL, {
          schema,
          harnessId: "sess_fence",
          leaseDurationMs: 5_000,
        });
        try {
          expect(healthy.fencingToken).toBe(2);
          await expect(
            zombie.commit(
              [[{ type: "conversation", value: { id: 10 as ConversationId } }]],
              () => {},
              ctx,
            ),
          ).rejects.toThrow(PostgresStorageLeaseLostError);

          await commitWrites(
            healthy,
            [{ type: "conversation", value: { id: 10 as ConversationId } }],
            ctx,
          );
          expect(await healthy.conversation(10 as ConversationId, ctx)).toBeDefined();
        } finally {
          await healthy.close(ctx);
        }
      } finally {
        await zombie.close(ctx);
        await dropSchema(adminPool, schema);
      }
    });

    it("delivers LISTEN/NOTIFY commit events with harnessId across connections", async () => {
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
        harnessId: "sess_notify",
        notify: { channel },
      });
      try {
        await commitWrites(
          writer,
          [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
          ctx,
        );
        const deadline = Date.now() + 2000;
        while (notifications.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(notifications).toHaveLength(1);
        expect(JSON.parse(notifications[0]!)).toMatchObject({
          schema,
          harnessId: "sess_notify",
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
