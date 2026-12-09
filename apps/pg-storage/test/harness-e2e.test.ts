import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  MemoryStorage,
  type Storage,
} from "@earendil-works/pi-durable";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { openPGliteStorage } from "../src/index";

const ctx = BACKGROUND_CONTEXT;

const FAKE_MODEL: Model<"openai-responses"> = {
  id: "fake-1",
  name: "Fake Model",
  api: "openai-responses",
  provider: "fake",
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
    api: FAKE_MODEL.api,
    provider: FAKE_MODEL.provider,
    model: FAKE_MODEL.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function createFakeModels(replyFn: (callIndex: number, signal?: AbortSignal) => Promise<string>) {
  let calls = 0;
  const models = createModels();

  const runStream: ProviderStreams["stream"] = (_model, _transcript, options) => {
    const callIndex = ++calls;
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        const text = await replyFn(callIndex, options?.signal);
        const msg = makeAssistantMessage(text);
        stream.push({ type: "done", reason: "stop", message: msg });
      } catch (err) {
        stream.push({
          type: "error",
          reason: options?.signal?.aborted ? "aborted" : "error",
          error: {
            ...makeAssistantMessage(""),
            stopReason: options?.signal?.aborted ? "aborted" : "error",
            errorMessage: err instanceof Error ? err.message : String(err),
          },
        });
      }
    })();
    return stream;
  };

  const provider = createProvider<"openai-responses">({
    id: "fake",
    name: "Fake Provider",
    auth: {
      apiKey: {
        name: "Fake API Key",
        resolve: async () => ({ auth: { type: "api_key", apiKey: "fake-key" } }),
      },
    },
    models: [FAKE_MODEL],
    api: {
      stream: runStream,
      streamSimple: runStream,
    },
  });
  models.setProvider(provider);
  return { models, callCount: () => calls };
}

function extractText(
  answer: { readonly model?: readonly { readonly role: string; readonly content: unknown }[] } | undefined,
): string {
  const msg = answer?.model?.[0];
  if (!msg || !Array.isArray(msg.content)) return "";
  const first = msg.content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" && typeof first.text === "string" ? first.text : "";
}

async function runSingleTurn(storage: Storage): Promise<string> {
  const { models } = createFakeModels(async () => "Paris is the capital of France.");
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, ctx);
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: "fake", modelId: "fake-1" } },
    });
    const sub = await root.submit(
      { type: "input", content: "What is the capital of France?" },
      ctx,
    );
    const settled = await sub.wait(ctx);
    expect(settled.status).toBe("done");
    if (settled.status !== "done" || settled.type !== "input") {
      throw new Error("Expected done input submission");
    }
    const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
    return extractText(answer);
  } finally {
    await harness.close(ctx);
  }
}

describe("Harness end-to-end on PostgresStorage", () => {
  it("produces the same conversation result as MemoryStorage", async () => {
    const memAnswer = await runSingleTurn(new MemoryStorage());

    const db = new PGlite();
    const pgStorage = await openPGliteStorage(db, { ownsDb: true });
    const pgAnswer = await runSingleTurn(pgStorage);

    expect(pgAnswer).toBe("Paris is the capital of France.");
    expect(pgAnswer).toBe(memAnswer);
  });

  it("resumes an interrupted turn after close and reopen", async () => {
    const db = new PGlite();
    try {
      // Phase 1: start a turn whose model call stalls until aborted by harness.close()
      let startedResolve!: () => void;
      const modelStarted = new Promise<void>((r) => {
        startedResolve = r;
      });
      const fake1 = createFakeModels(async (_call, signal) => {
        startedResolve();
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
        return "never";
      });

      const s1 = await openPGliteStorage(db, { ownsDb: false });
      const h1 = await Harness.open(s1, { models: fake1.models, registry: createRegistry() }, ctx);
      const root1 = await h1.root(ctx, {
        agent: { model: { provider: "fake", modelId: "fake-1" } },
      });
      const sub1 = await root1.submit(
        { type: "input", content: "Survive restart", requestId: "req-restart-1" },
        ctx,
      );
      await modelStarted;
      // Close mid-generation (simulating process shutdown/restart)
      await h1.close(ctx);

      // Phase 2: reopen PostgresStorage and Harness on the same database, then resume
      const fake2 = createFakeModels(async () => "Recovered cleanly after restart!");
      const s2 = await openPGliteStorage(db, { ownsDb: false });
      const h2 = await Harness.open(s2, { models: fake2.models, registry: createRegistry() }, ctx);
      try {
        h2.resume();
        const root2 = await h2.root(ctx);
        // Submitting with the same requestId deduplicates to the original submission
        const sub2 = await root2.submit(
          { type: "input", content: "Survive restart", requestId: "req-restart-1" },
          ctx,
        );
        expect(sub2.id).toBe(sub1.id);
        const settled = await sub2.wait(ctx);
        expect(settled.status).toBe("done");
        if (settled.status !== "done" || settled.type !== "input") {
          throw new Error("Expected recovered submission to be done");
        }
        const answer = await root2.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
        expect(extractText(answer)).toBe("Recovered cleanly after restart!");
      } finally {
        await h2.close(ctx);
      }
    } finally {
      await db.close();
    }
  });
});
