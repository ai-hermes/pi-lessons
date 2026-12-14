import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context as AiContext,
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
import { createStoragePoolFromDriver, fromPGlite, openPGliteStorage } from "../src/index";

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

function createFakeModels(
  replyFn: (callIndex: number, signal?: AbortSignal, aiCtx?: AiContext) => Promise<string>,
) {
  let calls = 0;
  const models = createModels();

  const runStream: ProviderStreams["stream"] = (_model, aiCtx, options) => {
    const callIndex = ++calls;
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        const text = await replyFn(callIndex, options?.signal, aiCtx);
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

async function runTurnOnReplica(
  storage: Storage,
  prompt: string,
  replyFn: (callIndex: number, signal?: AbortSignal, aiCtx?: AiContext) => Promise<string>,
): Promise<string> {
  const { models } = createFakeModels(replyFn);
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, ctx);
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: "fake", modelId: "fake-1" } },
    });
    const sub = await root.submit({ type: "input", content: prompt }, ctx);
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
    const memAnswer = await runTurnOnReplica(
      new MemoryStorage(),
      "What is the capital of France?",
      async () => "Paris is the capital of France.",
    );

    const db = new PGlite();
    const pgStorage = await openPGliteStorage(db, { ownsDb: true });
    const pgAnswer = await runTurnOnReplica(
      pgStorage,
      "What is the capital of France?",
      async () => "Paris is the capital of France.",
    );

    expect(pgAnswer).toBe("Paris is the capital of France.");
    expect(pgAnswer).toBe(memAnswer);
  });

  it("resumes an interrupted turn after close and reopen", async () => {
    const db = new PGlite();
    try {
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

      const s1 = await openPGliteStorage(db, { harnessId: "sess_resume", ownsDb: false });
      const h1 = await Harness.open(s1, { models: fake1.models, registry: createRegistry() }, ctx);
      const root1 = await h1.root(ctx, {
        agent: { model: { provider: "fake", modelId: "fake-1" } },
      });
      const sub1 = await root1.submit(
        { type: "input", content: "Survive restart", requestId: "req-restart-1" },
        ctx,
      );
      await modelStarted;
      await h1.close(ctx);

      const fake2 = createFakeModels(async () => "Recovered cleanly after restart!");
      const s2 = await openPGliteStorage(db, { harnessId: "sess_resume", ownsDb: false });
      const h2 = await Harness.open(s2, { models: fake2.models, registry: createRegistry() }, ctx);
      try {
        h2.resume();
        const root2 = await h2.root(ctx);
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

  it("scales horizontally across replicas: parallel user sessions + cross-replica multi-turn handoff", async () => {
    const db = new PGlite();
    // Simulate two stateless Web Server replicas sharing the same PostgreSQL database
    const replica1 = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      ownerId: "web-pod-1",
    });
    const replica2 = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      ownerId: "web-pod-2",
    });

    try {
      // 1. User A ("sess_zhang_1") on Replica 1 and User B ("sess_li_1") on Replica 2 run concurrently!
      const [zhangTurn1, liTurn1] = await Promise.all([
        replica1
          .open("sess_zhang_1")
          .then((s) => runTurnOnReplica(s, "Hello from Zhang turn 1", async () => "Hi Zhang (turn 1)")),
        replica2
          .open("sess_li_1")
          .then((s) => runTurnOnReplica(s, "Hello from Li turn 1", async () => "Hi Li (turn 1)")),
      ]);

      expect(zhangTurn1).toBe("Hi Zhang (turn 1)");
      expect(liTurn1).toBe("Hi Li (turn 1)");

      // 2. Load balancer routes Zhang's Turn 2 to Replica 2 — Replica 2 seamlessly sees Turn 1 history!
      let seenMessageCountOnReplica2 = 0;
      const zhangTurn2Storage = await replica2.open("sess_zhang_1");
      const zhangTurn2 = await runTurnOnReplica(
        zhangTurn2Storage,
        "Follow-up from Zhang turn 2",
        async (_call, _sig, aiCtx) => {
          seenMessageCountOnReplica2 = aiCtx?.messages.length ?? 0;
          return "Hi Zhang (turn 2 on replica 2)";
        },
      );

      expect(zhangTurn2).toBe("Hi Zhang (turn 2 on replica 2)");
      // Transcript on Replica 2 includes Turn 1 user + Turn 1 assistant + Turn 2 user (= 3 messages),
      // and zero messages from Li's session!
      expect(seenMessageCountOnReplica2).toBe(3);
    } finally {
      await db.close();
    }
  });
});
