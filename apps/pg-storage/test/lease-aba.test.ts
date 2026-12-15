import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";
import {
  fromPGlite,
  openPGliteStorage,
  PostgresStorage,
  PostgresStorageLeaseLostError,
  PostgresStorageLocked,
  type PgDriver,
} from "../src/index";

const options = { harnessId: "aba", ownsDb: false, leaseRenewIntervalMs: 0, leaseDurationMs: 60_000 };
const writes = [[{ type: "conversation" as const, value: { id: ROOT_CONVERSATION_ID } }]];

async function expire(db: PGlite): Promise<void> {
  await db.query("UPDATE durable_leases SET expires_at = CLOCK_TIMESTAMP() - INTERVAL '1 second' WHERE harness_id = $1", [options.harnessId]);
}

async function lease(db: PGlite) {
  return (await db.query("SELECT owner_id, fencing_token, expires_at FROM durable_leases WHERE harness_id = $1", [options.harnessId])).rows;
}

describe("lease generation survives release (ABA regressions)", () => {
  // Separate cases: a rejected commit sets leaseLost, which would mask a broken close().
  it.each(["commit", "close"] as const)("fences stale %s after takeover, release and reopen", async (operation) => {
    const db = new PGlite();
    const instances: PostgresStorage[] = [];
    try {
      const a = await openPGliteStorage(db, options);
      instances.push(a);
      await expire(db);
      const b = await openPGliteStorage(db, options);
      instances.push(b);
      expect([a.fencingToken, b.fencingToken]).toEqual([1, 2]);
      await b.close(ctx);
      const c = await openPGliteStorage(db, options);
      instances.push(c);
      const before = await lease(db);

      if (operation === "commit") {
        let callbacks = 0;
        await expect(a.commit(writes, () => { callbacks++; }, ctx)).rejects.toThrow(PostgresStorageLeaseLostError);
        expect(callbacks).toBe(0);
        expect(await c.conversation(ROOT_CONVERSATION_ID, ctx)).toBeUndefined();
      } else {
        await a.close(ctx);
      }
      expect(await lease(db)).toEqual(before);
      expect(c.fencingToken).toBe(3);
      await expect(openPGliteStorage(db, options)).rejects.toThrow(PostgresStorageLocked);
      expect(await c.commit(writes, () => {}, ctx)).toEqual({ kind: "stored", stored: 1 });
    } finally {
      for (const instance of instances) await instance.close(ctx);
      await db.close();
    }
  });

  it.each(["takeover", "owner mismatch"] as const)("fences stale heartbeats after %s", async (scenario) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const db = new PGlite();
    const inner = fromPGlite(db, { ownsDb: false });
    let renewalRows: number | undefined;
    let renewalFinished!: () => void;
    const renewed = new Promise<void>((resolve) => { renewalFinished = resolve; });
    const observed: PgDriver = {
      ...inner,
      reader: {
        async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
          const isRenewal = sql.trimStart().startsWith("UPDATE") && sql.includes("RETURNING fencing_token");
          try {
            const result = await inner.reader.query<R>(sql, params);
            if (isRenewal) renewalRows = result.rows.length;
            return result;
          } finally {
            if (isRenewal) renewalFinished();
          }
        },
      },
    };
    const instances: PostgresStorage[] = [];
    try {
      const a = await PostgresStorage.open(observed, { ...options, leaseRenewIntervalMs: 100 });
      instances.push(a);
      if (scenario === "takeover") {
        await expire(db);
        const b = await openPGliteStorage(db, options);
        instances.push(b);
        await b.close(ctx);
        instances.push(await openPGliteStorage(db, options));
      } else {
        await db.query("UPDATE durable_leases SET owner_id = 'other-owner' WHERE harness_id = $1", [options.harnessId]);
      }
      const before = await lease(db);
      vi.advanceTimersByTime(100);
      await renewed;
      expect(renewalRows).toBe(0);
      expect(await lease(db)).toEqual(before);
      await expect(a.commit(writes, () => {}, ctx)).rejects.toThrow(PostgresStorageLeaseLostError);
    } finally {
      for (const instance of instances) await instance.close(ctx);
      await db.close();
      vi.useRealTimers();
    }
  });

  it("preserves the generation when initialization fails after acquiring a lease", async () => {
    const db = new PGlite();
    const inner = fromPGlite(db, { ownsDb: false });
    const failing: PgDriver = {
      ...inner,
      reader: {
        query(sql, params) {
          if (sql.includes("INSERT INTO") && sql.includes("durable_metadata")) {
            throw new Error("injected initialization failure");
          }
          return inner.reader.query(sql, params);
        },
      },
    };
    try {
      await expect(PostgresStorage.open(failing, options)).rejects.toThrow("injected initialization failure");
      const next = await openPGliteStorage(db, options);
      try {
        expect(next.fencingToken).toBe(2);
        await next.commit(writes, () => {}, ctx);
      } finally {
        await next.close(ctx);
      }
      const reopened = await openPGliteStorage(db, options);
      expect(reopened.fencingToken).toBe(3);
      await reopened.close(ctx);
    } finally {
      await db.close();
    }
  });

  it.each(["commit", "close"] as const)("checks owner as well as generation during %s", async (operation) => {
    const db = new PGlite();
    const a = await openPGliteStorage(db, options);
    try {
      // Simulate an equal generation owned by someone else to exercise the owner guard independently.
      await db.query("UPDATE durable_leases SET owner_id = 'other-owner' WHERE harness_id = $1", [options.harnessId]);
      const before = await lease(db);
      if (operation === "commit") {
        await expect(a.commit(writes, () => {}, ctx)).rejects.toThrow(PostgresStorageLeaseLostError);
      } else {
        await a.close(ctx);
      }
      expect(await lease(db)).toEqual(before);
    } finally {
      await a.close(ctx);
      await db.close();
    }
  });

  // The owner guard is the last line of defence when the generation itself is lost — e.g. a writer
  // running an older version still deletes the lease row, or a cleanup job removes a released row.
  it.each(["commit", "close"] as const)("fences a stale %s by owner after the generation is reset", async (operation) => {
    const db = new PGlite();
    const instances: PostgresStorage[] = [];
    try {
      const a = await openPGliteStorage(db, options);
      instances.push(a);
      // Drop the row the way an older writer would, so the next open restarts the generation at 1.
      await db.query("DELETE FROM durable_leases WHERE harness_id = $1", [options.harnessId]);
      const b = await openPGliteStorage(db, options);
      instances.push(b);
      expect([a.fencingToken, b.fencingToken]).toEqual([1, 1]);
      const before = await lease(db);

      if (operation === "commit") {
        let callbacks = 0;
        await expect(a.commit(writes, () => { callbacks++; }, ctx)).rejects.toThrow(PostgresStorageLeaseLostError);
        expect(callbacks).toBe(0);
      } else {
        // A stale release must not expire or steal the lease the new owner just acquired.
        await a.close(ctx);
      }
      expect(await lease(db)).toEqual(before);
      expect(await b.commit(writes, () => {}, ctx)).toEqual({ kind: "stored", stored: 1 });
    } finally {
      for (const instance of instances) await instance.close(ctx);
      await db.close();
    }
  });
});
