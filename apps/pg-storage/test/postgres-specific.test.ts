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
  fromPGlite,
  openPGliteStorage,
  PostgresStorage,
  PostgresStorageClosedError,
  PostgresStorageReadOnlyError,
  type PgDriver,
  type PgExecutor,
  type PgWriterConnection,
} from "../src/index";

const ctx = BACKGROUND_CONTEXT;

function countingDriver(inner: PgDriver): { driver: PgDriver; count: () => number; reset: () => void } {
  let queries = 0;
  const wrapExec = (exec: PgExecutor): PgExecutor => ({
    query(sql, params) {
      queries++;
      return exec.query(sql, params);
    },
  });
  const driver: PgDriver = {
    reader: wrapExec(inner.reader),
    readTransaction: (fn) => inner.readTransaction((tx) => fn(wrapExec(tx))),
    async acquireWriter(): Promise<PgWriterConnection> {
      const w = await inner.acquireWriter();
      return {
        query: wrapExec(w).query,
        transaction: (fn) => w.transaction((tx) => fn(wrapExec(tx))),
        release: (destroy) => w.release(destroy),
      };
    },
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

describe("PostgresStorage (PGlite specific behaviors)", () => {
  it("preserves mintId monotonicity across reopen", async () => {
    const db = new PGlite();
    try {
      const s1 = await openPGliteStorage(db, { ownsDb: false });
      const id1 = await s1.mintId<ConversationId>();
      const id2 = await s1.mintId<EntryId>();
      expect(id2).toBeGreaterThan(id1);

      // Commit with a higher explicit ID (e.g. 500) to verify reopen advances past stored max.
      await commitWrites(
        s1,
        [
          { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
          {
            type: "entry",
            value: {
              id: 500 as EntryId,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "test.msg",
              data: { hello: "world" },
            },
          },
        ],
        ctx,
      );
      await s1.close(ctx);

      const s2 = await openPGliteStorage(db, { ownsDb: false });
      const nextAfterReopen = await s2.mintId<EntryId>();
      expect(nextAfterReopen).toBeGreaterThan(500);
      await s2.close(ctx);
    } finally {
      await db.close();
    }
  });

  it("isolates data across schemas and prefixes in the same database", async () => {
    const db = new PGlite();
    try {
      const sA = await openPGliteStorage(db, { schema: "tenant_a", ownsDb: false });
      const sB = await openPGliteStorage(db, { schema: "tenant_b", ownsDb: false });
      const sPrefixed = await openPGliteStorage(db, {
        schema: "tenant_a",
        prefix: "alt_",
        ownsDb: false,
      });

      await commitWrites(sA, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
      expect(await sA.conversation(ROOT_CONVERSATION_ID, ctx)).toBeDefined();
      expect(await sB.conversation(ROOT_CONVERSATION_ID, ctx)).toBeUndefined();
      expect(await sPrefixed.conversation(ROOT_CONVERSATION_ID, ctx)).toBeUndefined();

      await sA.close(ctx);
      await sB.close(ctx);
      await sPrefixed.close(ctx);
    } finally {
      await db.close();
    }
  });

  it("supports readOnly mode without allowing commits", async () => {
    const db = new PGlite();
    try {
      const writer = await openPGliteStorage(db, { ownsDb: false });
      await commitWrites(writer, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
      await writer.close(ctx);

      const reader = await openPGliteStorage(db, { readOnly: true, ownsDb: false });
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
      await expect(reader.conversation(ROOT_CONVERSATION_ID, ctx)).rejects.toThrow(
        PostgresStorageClosedError,
      );
    } finally {
      await db.close();
    }
  });

  it("commits 1,000 entries in a constant number of SQL statements", async () => {
    const db = new PGlite();
    const counted = countingDriver(fromPGlite(db, { ownsDb: true }));
    const storage = await PostgresStorage.open(counted.driver);
    try {
      await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);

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
      // Should be ~5 statements inside the transaction (metadata FOR UPDATE, record_ids check,
      // record_ids bulk insert, entries bulk insert, metadata update) — definitely <= 10!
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

  it("emits pg_notify when notify channel is configured", async () => {
    const db = new PGlite();
    const storage = await openPGliteStorage(db, {
      ownsDb: true,
      notify: { channel: "pi_durable_commits" },
    });
    try {
      const received: string[] = [];
      await db.listen("pi_durable_commits", (payload) => {
        received.push(payload);
      });

      await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], ctx);
      // Give PGlite a tick to dispatch notification callback.
      await new Promise((r) => setTimeout(r, 20));

      expect(received).toHaveLength(1);
      const parsed = JSON.parse(received[0]!);
      expect(parsed).toMatchObject({
        schema: "public",
        prefix: "",
        seqFrom: 1,
        seqTo: 1,
        count: 1,
      });
    } finally {
      await storage.close(ctx);
    }
  });
});
