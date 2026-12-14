import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { PGlite } from "@electric-sql/pglite";
import {
  createPostgresStoragePool,
  createStoragePoolFromDriver,
  fromPGlite,
  type PostgresStoragePool,
} from "../src/index";

const ctx = BACKGROUND_CONTEXT;

const DEMO_MODEL: Model<"openai-responses"> = {
  id: "demo-1",
  name: "Demo Model",
  api: "openai-responses",
  provider: "demo",
  baseUrl: "http://localhost",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: DEMO_MODEL.api,
    provider: DEMO_MODEL.provider,
    model: DEMO_MODEL.id,
    usage: {
      input: 12,
      output: 8,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function createDemoModels(reply: string) {
  const models = createModels();
  const runStream: ProviderStreams["stream"] = () => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "done", reason: "stop", message: makeAssistantMessage(reply) });
    });
    return stream;
  };
  models.setProvider(
    createProvider<"openai-responses">({
      id: "demo",
      name: "Demo Provider",
      auth: {
        apiKey: {
          name: "Demo Key",
          resolve: async () => ({ auth: { type: "api_key", apiKey: "demo-key" } }),
        },
      },
      models: [DEMO_MODEL],
      api: { stream: runStream, streamSimple: runStream },
    }),
  );
  return models;
}

async function runSessionTurn(pool: PostgresStoragePool, harnessId: string, prompt: string) {
  const storage = await pool.open(harnessId);
  const harness = await Harness.open(
    storage,
    {
      models: createDemoModels(`Reply for [${harnessId}]: processed "${prompt}"`),
      registry: createRegistry(),
    },
    ctx,
  );
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: "demo", modelId: "demo-1" } },
    });
    const sub = await root.submit({ type: "input", content: prompt }, ctx);
    const settled = await sub.wait(ctx);
    if (settled.status === "done" && settled.type === "input") {
      const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
      const msg = answer?.model?.[0];
      console.log(`[${harnessId}]`, msg && "content" in msg ? msg.content : msg);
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
        notify: { channel: "pi_durable_commits" },
      })
    : createStoragePoolFromDriver(fromPGlite(new PGlite(), { ownsDb: true }));

  console.log(
    databaseUrl
      ? `Connected to shared PostgreSQL pool (${databaseUrl})`
      : "Running shared storage pool with in-process PGlite (set DATABASE_URL for real PostgreSQL)",
  );

  try {
    // Run two distinct user sessions concurrently against the same schema & pool
    await Promise.all([
      runSessionTurn(storagePool, "sess_alice_01", "Hello from Alice"),
      runSessionTurn(storagePool, "sess_bob_01", "Hello from Bob"),
    ]);
  } finally {
    await storagePool.close();
  }
}

await main();
