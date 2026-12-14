import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type EntryId,
  type Seq,
  type StorageWrite,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  createStoragePoolFromDriver,
  fromPGlite,
  openPGliteStorage,
  PostgresStorage,
  PostgresStorageClosedError,
  PostgresStorageLeaseLostError,
  PostgresStorageLocked,
  PostgresStorageReadOnlyError,
  type PgDriver,
  type PgExecutor,
} from "../src/index";

const ctx = BACKGROUND_CONTEXT;

function countingDriver(inner: PgDriver): {
  driver: PgDriver;
  count: () => number;
  reset: () => void;
} {
  let queries = 0;
  const wrapExec = (exec: PgExecutor): PgExecutor => ({
    query(sql, params) {
      queries++;
      return exec.query(sql, params);
    },
  });
  const driver: PgDriver = {
    reader: wrapExec(inner.reader),
    migratedSchemas: inner.migratedSchemas,
    readTransaction: (fn) => inner.readTransaction((tx) => fn(wrapExec(tx))),
    writeTransaction: (fn) => inner.writeTransaction((tx) => fn(wrapExec(tx))),
    close: () => inner.close(),
  };
  return {
    driver,
    count: () => queries,
    reset: () => {
      queries = 0;
    },
  };
}

describe("PostgresStorage (multi-harness, leases & PostgreSQL behaviors)", () => {
  it("preserves mintId monotonicity across reopen", async () => {
    const db = new PGlite();
    try {
      const s1 = await openPGliteStorage(db, { harnessId: "sess_mono", ownsDb: false });
      await commitWrites(s1, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
      const id1 = await s1.mintId<EntryId>();
      const id2 = await s1.mintId<EntryId>();
      expect(id1).toBe(2);
      expect(id2).toBe(3);

      await commitWrites(
        s1,
        [
          {
            type: "entry",
            value: {
              id: 50 as EntryId,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "test.entry",
              data: { hello: "world" },
            },
          },
        ],
        ctx,
      );
      await s1.close(ctx);
      await expect(s1.mintId()).rejects.toThrow(PostgresStorageClosedError);

      const s2 = await openPGliteStorage(db, { harnessId: "sess_mono", ownsDb: false });
      const nextAfterReopen = await s2.mintId<EntryId>();
      expect(nextAfterReopen).toBe(51);

      const conv = await s2.conversation(ROOT_CONVERSATION_ID, ctx);
      expect(conv?.id).toBe(ROOT_CONVERSATION_ID);
      await s2.close(ctx);
    } finally {
      await db.close();
    }
  });

  it("runs multiple harnessIds concurrently in the same schema with isolated ID spaces", async () => {
    const db = new PGlite();
    const pool = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: true }));
    try {
      // Two sessions opened simultaneously in the SAME public schema — both use ROOT_CONVERSATION_ID = 1!
      const [sessA, sessB] = await Promise.all([
        pool.open("sess_user_a"),
        pool.open("sess_user_b"),
      ]);

      try {
        await Promise.all([
          commitWrites(
            sessA,
            [
              { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
              {
                type: "entry",
                value: {
                  id: 2 as EntryId,
                  conversationId: ROOT_CONVERSATION_ID,
                  kind: "msg",
                  data: { owner: "A" },
                },
              },
            ],
            ctx,
          ),
          commitWrites(
            sessB,
            [
              { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
              {
                type: "entry",
                value: {
                  id: 2 as EntryId,
                  conversationId: ROOT_CONVERSATION_ID,
                  kind: "msg",
                  data: { owner: "B" },
                },
              },
            ],
            ctx,
          ),
        ]);

        const [entryA, entryB] = await Promise.all([
          sessA.entry(2 as EntryId, ctx),
          sessB.entry(2 as EntryId, ctx),
        ]);
        expect(entryA?.entry.data).toEqual({ owner: "A" });
        expect(entryB?.entry.data).toEqual({ owner: "B" });
      } finally {
        await Promise.all([sessA.close(ctx), sessB.close(ctx)]);
      }
    } finally {
      await pool.close();
    }
  });

  it("enforces single-writer lease per harnessId and supports lockTimeoutMs handoff", async () => {
    const db = new PGlite();
    const replica1 = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      ownerId: "pod-1",
    });
    const replica2 = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      ownerId: "pod-2",
    });

    try {
      const w1 = await replica1.open("sess_shared");
      expect(w1.fencingToken).toBe(1);

      // Replica 2 trying to open the SAME harnessId fails immediately when lockTimeoutMs = 0
      await expect(replica2.open("sess_shared")).rejects.toThrow(PostgresStorageLocked);

      // Meanwhile Replica 2 opening a DIFFERENT harnessId succeeds immediately without contention
      const other = await replica2.open("sess_other");
      await other.close(ctx);

      // Replica 2 waiting with lockTimeoutMs acquires lease as soon as Replica 1 closes
      const closeTimer = setTimeout(() => {
        void w1.close(ctx);
      }, 60);
      try {
        const w2 = await replica2.open("sess_shared", { lockTimeoutMs: 2_000 });
        try {
          await commitWrites(
            w2,
            [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
            ctx,
          );
          expect(await w2.conversation(ROOT_CONVERSATION_ID, ctx)).toBeDefined();
        } finally {
          await w2.close(ctx);
        }
      } finally {
        clearTimeout(closeTimer);
      }
    } finally {
      await db.close();
    }
  });

  it("takes over expired lease after replica crash and fences zombie writer commits", async () => {
    const db = new PGlite();
    const replica1 = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      ownerId: "pod-zombie",
    });
    const replica2 = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      ownerId: "pod-healthy",
    });

    try {
      // Replica 1 opens with a short TTL and heartbeats disabled (simulating GC freeze / network partition)
      const zombie = await replica1.open("sess_failover", {
        leaseDurationMs: 100,
        leaseRenewIntervalMs: 0,
      });
      expect(zombie.fencingToken).toBe(1);
      await commitWrites(
        zombie,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        ctx,
      );

      // Wait for Replica 1's lease TTL to expire
      await new Promise((r) => setTimeout(r, 140));

      // Replica 2 takes over the expired lease; fencing_token advances monotonically 1 -> 2
      const takeover = await replica2.open("sess_failover", { leaseDurationMs: 5_000 });
      expect(takeover.fencingToken).toBe(2);

      // Zombie Replica 1 wakes up and tries to commit — MUST be rejected by fencing_token check!
      await expect(
        zombie.commit(
          [
            [
              {
                type: "entry",
                value: {
                  id: 2 as EntryId,
                  conversationId: ROOT_CONVERSATION_ID,
                  kind: "zombie.write",
                  data: { corrupted: true },
                },
              },
            ],
          ],
          () => {},
          ctx,
        ),
      ).rejects.toThrow(PostgresStorageLeaseLostError);

      // Zombie write did not land; healthy Replica 2 writes id=2 cleanly
      expect(await takeover.entry(2 as EntryId, ctx)).toBeUndefined();
      await commitWrites(
        takeover,
        [
          {
            type: "entry",
            value: {
              id: 2 as EntryId,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "healthy.write",
              data: { ok: true },
            },
          },
        ],
        ctx,
      );
      expect((await takeover.entry(2 as EntryId, ctx))?.entry.data).toEqual({ ok: true });

      await takeover.close(ctx);
      await zombie.close(ctx);
    } finally {
      await db.close();
    }
  });

  it("isolates data across schemas in the same database", async () => {
    const db = new PGlite();
    try {
      const sA = await openPGliteStorage(db, { schema: "tenant_a", ownsDb: false });
      const sB = await openPGliteStorage(db, { schema: "tenant_b", ownsDb: false });

      await commitWrites(sA, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
      expect(await sA.conversation(ROOT_CONVERSATION_ID, ctx)).toBeDefined();
      expect(await sB.conversation(ROOT_CONVERSATION_ID, ctx)).toBeUndefined();

      await sA.close(ctx);
      await sB.close(ctx);
    } finally {
      await db.close();
    }
  });

  it("supports readOnly mode alongside an active writer without acquiring a lease", async () => {
    const db = new PGlite();
    const pool = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: true }));
    try {
      const writer = await pool.open("sess_ro");
      const reader = await pool.openReadOnly("sess_ro");

      // Uninitialized readOnly session also works gracefully without throwing
      const emptyReader = await pool.openReadOnly("sess_never_created");
      expect(await emptyReader.conversation(ROOT_CONVERSATION_ID, ctx)).toBeUndefined();
      await emptyReader.close(ctx);

      await commitWrites(
        writer,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        ctx,
      );
      const conv = await reader.conversation(ROOT_CONVERSATION_ID, ctx);
      expect(conv?.id).toBe(ROOT_CONVERSATION_ID);

      await expect(
        reader.commit(
          [[{ type: "conversation", value: { id: 99 as ConversationId } }]],
          () => {},
          ctx,
        ),
      ).rejects.toThrow(PostgresStorageReadOnlyError);

      await reader.close(ctx);
      await writer.close(ctx);
    } finally {
      await pool.close();
    }
  });

  it("commits 1,000 entries in a constant number of SQL statements", async () => {
    const db = new PGlite();
    const counted = countingDriver(fromPGlite(db, { ownsDb: true }));
    const storage = await PostgresStorage.open(counted.driver);
    try {
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        ctx,
      );

      const writes: StorageWrite[] = [];
      for (let i = 0; i < 1000; i++) {
        const id = await storage.mintId<EntryId>();
        writes.push({
          type: "entry",
          value: {
            id,
            conversationId: ROOT_CONVERSATION_ID,
            kind: "bench.entry",
            data: { i },
          },
        });
      }

      counted.reset();
      const seqs: Seq[] = [];
      const res = await storage.commit([writes], (_idx, seq) => seqs.push(seq), ctx);
      expect(res).toEqual({ kind: "stored", stored: 1 });
      expect(seqs).toHaveLength(1);
      // 6 statements inside the transaction: lease verify+extend, metadata FOR UPDATE,
      // record_ids check, record_ids bulk insert, entries bulk insert, metadata update.
      expect(counted.count()).toBeLessThanOrEqual(10);

      const page = await storage.scanEntries(
        { conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
        1000,
        undefined,
        ctx,
      );
      expect(page.items).toHaveLength(1000);
    } finally {
      await storage.close(ctx);
    }
  });

  it("emits pg_notify with harnessId when notify channel is configured", async () => {
    const db = new PGlite();
    const storage = await openPGliteStorage(db, {
      harnessId: "sess_notify",
      ownsDb: true,
      notify: { channel: "pi_durable_commits" },
    });
    try {
      const received: string[] = [];
      await db.listen("pi_durable_commits", (payload) => {
        received.push(payload);
      });

      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        ctx,
      );
      await new Promise((r) => setTimeout(r, 20));

      expect(received).toHaveLength(1);
      const parsed = JSON.parse(received[0]!);
      expect(parsed).toMatchObject({
        schema: "public",
        harnessId: "sess_notify",
        seqFrom: 1,
        seqTo: 1,
        count: 1,
      });
    } finally {
      await storage.close(ctx);
    }
  });
});
