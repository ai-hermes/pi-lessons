import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";

// Load `apps/pg-storage/.env` regardless of whether the script is launched from repo root or package root.
const PACKAGE_ENV_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../.env");
loadDotenv({ path: PACKAGE_ENV_PATH });

export interface ExampleModelSetup {
  readonly mode: "deepseek" | "mock";
  readonly provider: string;
  readonly modelId: string;
  readonly models: MutableModels;
}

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

function makeDeepSeekModel(id: string, baseUrl: string): Model<"openai-completions"> {
  const isReasoner = id.includes("reasoner") || id.includes("r1");
  return {
    id,
    name: `DeepSeek (${id})`,
    api: "openai-completions",
    provider: "deepseek",
    baseUrl,
    reasoning: isReasoner,
    input: ["text"],
    cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: isReasoner ? 64_000 : 8192,
    compat: {
      supportsStore: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: isReasoner,
      thinkingFormat: "deepseek",
      supportsStrictMode: false,
      supportsMidConvoSystemMessages: true,
    },
  };
}

function makeMockAssistantMessage(text: string): AssistantMessage {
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

/**
 * Returns a real DeepSeek provider when `DEEPSEEK_API_KEY` is configured in `.env` / environment,
 * or falls back to a deterministic in-process mock model for offline testing.
 */
export function createExampleModels(
  mockReplyFn: (lastUserText: string, messageCount: number) => string,
): ExampleModelSetup {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (apiKey && !apiKey.startsWith("sk-your-")) {
    const baseUrl = (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com").replace(
      /\/+$/,
      "",
    );
    const modelId = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";

    const builtin = deepseekProvider();
    const builtinModels = builtin.getModels();
    const extraModelIds = new Set(["deepseek-chat", "deepseek-reasoner", modelId]);
    const existingIds = new Set(builtinModels.map((m) => m.id));
    const extraModels = [...extraModelIds]
      .filter((id) => !existingIds.has(id))
      .map((id) => makeDeepSeekModel(id, baseUrl));

    const models = createModels();
    models.setProvider(
      createProvider<"openai-completions">({
        id: "deepseek",
        name: "DeepSeek",
        baseUrl,
        auth: {
          apiKey: {
            name: "DeepSeek API Key",
            resolve: async () => ({ auth: { type: "api_key", apiKey } }),
          },
        },
        models: [
          ...builtinModels.map((m) => ({ ...m, baseUrl })),
          ...extraModels,
        ],
        api: {
          stream: builtin.stream,
          streamSimple: builtin.streamSimple,
        },
      }),
    );

    return { mode: "deepseek", provider: "deepseek", modelId, models };
  }

  const models = createModels();
  const runStream: ProviderStreams["stream"] = (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const lastUserMsg = [...context.messages].reverse().find((m) => m.role === "user");
    const lastText =
      typeof lastUserMsg?.content === "string"
        ? lastUserMsg.content
        : JSON.stringify(lastUserMsg?.content ?? "");
    const reply = mockReplyFn(lastText, context.messages.length);
    queueMicrotask(() => {
      stream.push({ type: "done", reason: "stop", message: makeMockAssistantMessage(reply) });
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

  return { mode: "mock", provider: "demo", modelId: DEMO_MODEL.id, models };
}
