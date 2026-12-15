import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { PGlite } from "@electric-sql/pglite";
import {
  createPostgresStoragePool,
  createStoragePoolFromDriver,
  fromPGlite,
  type PostgresStoragePool,
} from "../src/index";
import { createExampleModels } from "./models";

const ctx = BACKGROUND_CONTEXT;

async function runSessionTurn(pool: PostgresStoragePool, harnessId: string, prompt: string) {
  const modelSetup = createExampleModels(
    (lastUserText) => `Reply for [${harnessId}]: processed "${lastUserText}"`,
  );
  const storage = await pool.open(harnessId);
  const harness = await Harness.open(
    storage,
    {
      models: modelSetup.models,
      registry: createRegistry(),
    },
    ctx,
  );
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: modelSetup.provider, modelId: modelSetup.modelId } },
    });
    const sub = await root.submit({ type: "input", content: prompt }, ctx);
    const settled = await sub.wait(ctx);
    if (settled.status === "done" && settled.type === "input") {
      const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
      const msg = answer?.model?.[0];
      console.log(`[${harnessId} | ${modelSetup.mode}:${modelSetup.modelId}]`, msg && "content" in msg ? msg.content : msg);
    } else {
      console.log(`[${harnessId}] status=${settled.status}`, settled);
    }
  } finally {
    await harness.close(ctx);
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  const storagePool = databaseUrl
    ? await createPostgresStoragePool(databaseUrl, {
        schema: process.env.PG_SCHEMA ?? "public",
        autoMigrate: process.env.PG_AUTO_MIGRATE === "true",
        notify: { channel: "pi_durable_commits" },
      })
    : createStoragePoolFromDriver(fromPGlite(new PGlite(), { ownsDb: true }));

  console.log(
    databaseUrl
      ? `Connected to shared PostgreSQL pool (${databaseUrl})`
      : "Running shared storage pool with in-process PGlite (set DATABASE_URL in .env for real PostgreSQL)",
  );

  try {
    // Run two distinct user sessions concurrently against the same schema & pool
    await Promise.all([
      runSessionTurn(storagePool, "sess_alice_01", "用一句话介绍你自己（Alice 的会话）"),
      runSessionTurn(storagePool, "sess_bob_01", "用一句话介绍你自己（Bob 的会话）"),
    ]);
  } finally {
    await storagePool.close();
  }
}

await main();
