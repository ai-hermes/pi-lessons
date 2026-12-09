import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { openPGliteStorage } from "../src/index";

registerStorageConformance(
  { describe, expect, it },
  "PostgresStorage (PGlite)",
  async (use) => {
    const db = new PGlite();
    const storage = await openPGliteStorage(db, { ownsDb: true });
    try {
      await use(storage);
    } finally {
      try {
        await storage.close(BACKGROUND_CONTEXT);
      } catch {
        // Test case may have already closed storage.
      }
    }
  },
);
