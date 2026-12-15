/**
 * 复杂端到端业务演练：把 pi-durable + PostgreSQL 全部核心实体与表跑出真实数据
 *
 * 演练链路（harness_id = "demo_walkthrough"）：
 *   1. Pod 1 抢租约 -> Turn 1：DeepSeek 连续调用两个工具（lookup_service_status + read_error_logs）
 *      排查 billing-api 故障 -> 写入可回溯文档 IncidentNotesDoc（生成 base 快照）-> 释放租约
 *   2. Pod 2 跨副本接手 -> Turn 2：无缝读取上轮上下文给出修复建议 -> 更新 IncidentNotesDoc（生成 Chord delta）
 *      -> 从 Turn 1 回答节点 fork 出一条子 Conversation（按 asOf 历史时间点复制文档）
 *
 * 运行前请确保：
 *   1) ~/.kiri/bin/docker compose up -d --wait
 *   2) pnpm --filter pi-durable-pg db:init
 *   3) apps/pg-storage/.env 中已配置 DATABASE_URL 与 DEEPSEEK_API_KEY
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
  type EntryId,
} from "@earendil-works/pi-durable";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import {
  createPostgresStoragePool,
  createStoragePoolFromDriver,
  fromPGlite,
  type PostgresStoragePool,
} from "../src/index";
import { createExampleModels } from "./models";

const ctx = BACKGROUND_CONTEXT;
const HARNESS_ID = "demo_walkthrough";

// 1. 自定义一个可回溯、支持 fork="asOf" 的会话级文档
const IncidentNotesDoc = defineDoc({
  kind: "ops.incident_notes",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({
    service: "",
    status: "open",
    findings: [] as string[],
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 5,
});

// 2. 自定义两个排查工具，打包为一个 pi-durable Extension
const lookupServiceStatusTool = defineTool({
  name: "lookup_service_status",
  description: "Query health status and latency metrics of a microservice.",
  parameters: {
    type: "object",
    properties: {
      service: { type: "string", description: "Service name, e.g. billing-api" },
    },
    required: ["service"],
  } as const,
  replay: "safe",
  async execute(args) {
    const service = String((args as { service?: string }).service ?? "unknown");
    console.log(`  [Tool] lookup_service_status(service="${service}")`);
    return {
      output: [
        {
          type: "text" as const,
          text: JSON.stringify({
            service,
            status: "degraded",
            errorRate: "18.4%",
            p99LatencyMs: 4200,
            hint: "High DB pool exhaustion errors detected; inspect error logs.",
          }),
        },
      ],
    };
  },
});

const readErrorLogsTool = defineTool({
  name: "read_error_logs",
  description: "Fetch recent error log lines for a microservice.",
  parameters: {
    type: "object",
    properties: {
      service: { type: "string", description: "Service name" },
      limit: { type: "number", description: "Max log lines to return" },
    },
    required: ["service"],
  } as const,
  replay: "safe",
  async execute(args) {
    const { service = "unknown", limit = 3 } = args as { service?: string; limit?: number };
    console.log(`  [Tool] read_error_logs(service="${service}", limit=${limit})`);
    const logs = [
      "[ERROR] pg-pool: timeout waiting for idle connection (max=10, waiting=47)",
      "[ERROR] billing-worker: transaction held open 32s while awaiting external webhook",
      "[ERROR] pg-pool: connection terminated unexpectedly (57P01)",
    ].slice(0, limit);
    return {
      output: [{ type: "text" as const, text: logs.join("\n") }],
    };
  },
});

const opsExtension = defineExtension({
  name: "ops-tools",
  tools: [lookupServiceStatusTool, readErrorLogsTool],
});

function buildRegistry() {
  const registry = createRegistry();
  registry.install(opsExtension);
  return registry;
}

function extractText(
  answer: { readonly model?: readonly { readonly role: string; readonly content: unknown }[] } | undefined,
): string {
  const msg = answer?.model?.[0];
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b: { type?: string }) => b.type === "text")
    .map((b: { text?: string }) => b.text ?? "")
    .join("");
}

async function cleanPreviousWalkthrough(pool: Pool, schema: string) {
  const tables = [
    "durable_leases",
    "durable_metadata",
    "record_ids",
    "conversations",
    "entries",
    "tasks",
    "submissions",
    "documents",
    "document_revisions",
  ];
  for (const t of tables) {
    await pool.query(`DELETE FROM "${schema}"."${t}" WHERE harness_id = $1`, [HARNESS_ID]);
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const schema = process.env.PG_SCHEMA?.trim() || "public";
  const modelSetup = createExampleModels((lastText) => `[Mock] 已处理：${lastText}`);

  let pgPool: Pool | undefined;
  let pod1Pool: PostgresStoragePool;
  let pod2Pool: PostgresStoragePool;

  if (databaseUrl) {
    pgPool = new Pool({ connectionString: databaseUrl, max: 10 });
    await cleanPreviousWalkthrough(pgPool, schema);
    pod1Pool = await createPostgresStoragePool(pgPool, {
      schema,
      ownerId: "web-pod-1",
      autoMigrate: false,
    });
    pod2Pool = await createPostgresStoragePool(pgPool, {
      schema,
      ownerId: "web-pod-2",
      autoMigrate: false,
    });
    console.log(`Connected to PostgreSQL (${databaseUrl}), model=${modelSetup.mode}:${modelSetup.modelId}`);
  } else {
    const db = new PGlite();
    pod1Pool = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: false }), {
      schema,
      ownerId: "web-pod-1",
    });
    pod2Pool = createStoragePoolFromDriver(fromPGlite(db, { ownsDb: true }), {
      schema,
      ownerId: "web-pod-2",
    });
    console.log(`Running on PGlite, model=${modelSetup.mode}:${modelSetup.modelId}`);
  }

  let turn1AnswerId: EntryId;

  // ==========================================================================
  // Phase 1: Pod 1 执行 Turn 1（多步工具调用 + 写入 IncidentNotesDoc base 快照）
  // ==========================================================================
  console.log("\n=== Phase 1: web-pod-1 处理 Turn 1（故障排查 + 工具调用）===");
  const s1 = await pod1Pool.open(HARNESS_ID);
  const h1 = await Harness.open(
    s1,
    { models: modelSetup.models, registry: buildRegistry() },
    ctx,
  );
  try {
    const root = await h1.root(ctx, {
      agent: {
        model: { provider: modelSetup.provider, modelId: modelSetup.modelId },
        extensions: [opsExtension],
      },
    });
    const sub1 = await root.submit(
      {
        type: "input",
        requestId: "req-turn-1",
        content:
          "请先调用 lookup_service_status 检查 billing-api 的状态，如果发现异常，再调用 read_error_logs 读取最近 3 条报错日志，最后用两句话给出排查结论。",
      },
      ctx,
    );
    const settled1 = await sub1.wait(ctx);
    if (settled1.status !== "done" || settled1.type !== "input") {
      throw new Error(`Turn 1 did not finish cleanly: ${JSON.stringify(settled1)}`);
    }
    turn1AnswerId = settled1.answer;
    const ans1 = await root.commit((tx) => tx.entry(AssistantEntry, settled1.answer), ctx);
    console.log("Turn 1 Answer:", extractText(ans1));

    // 写入会话级自定义文档（第 1 次写入 -> document_revisions 生成 kind='base'）
    await root.commit(async (tx) => {
      const draft = await tx.doc(IncidentNotesDoc, root.id);
      draft.service = "billing-api";
      draft.status = "investigating";
      draft.findings.push("DB pool exhausted while holding tx during webhook wait");
    }, ctx);
  } finally {
    await h1.close(ctx);
    console.log("web-pod-1 已关闭并释放 durable_leases 租约");
  }

  // ==========================================================================
  // Phase 2: Pod 2 跨副本接手 Turn 2 + 更新文档（delta）+ Fork 子会话
  // ==========================================================================
  console.log("\n=== Phase 2: web-pod-2 跨副本接手 Turn 2 + 文档增量更新 + Fork ===");
  const s2 = await pod2Pool.open(HARNESS_ID);
  const h2 = await Harness.open(
    s2,
    { models: modelSetup.models, registry: buildRegistry() },
    ctx,
  );
  try {
    const root2 = await h2.root(ctx);
    const sub2 = await root2.submit(
      {
        type: "input",
        requestId: "req-turn-2",
        content: "基于刚才查到的 billing-api 报错，给出 2 条最直接的修复建议，每条不超过 25 个字。",
      },
      ctx,
    );
    const settled2 = await sub2.wait(ctx);
    if (settled2.status !== "done" || settled2.type !== "input") {
      throw new Error(`Turn 2 did not finish cleanly: ${JSON.stringify(settled2)}`);
    }
    const ans2 = await root2.commit((tx) => tx.entry(AssistantEntry, settled2.answer), ctx);
    console.log("Turn 2 Answer:", extractText(ans2));

    // 第 2 次更新自定义文档 -> document_revisions 生成 kind='delta'（Chord JSON diff）
    await root2.commit(async (tx) => {
      const draft = await tx.doc(IncidentNotesDoc, root2.id);
      draft.status = "mitigated";
      draft.findings.push("Move webhook call outside DB transaction and raise pool limit");
    }, ctx);

    // 从 Turn 1 的回答节点分叉出一条新 Conversation（同时按 fork='asOf' 复制当时的 IncidentNotesDoc）
    const forked = await root2.fork(
      turn1AnswerId,
      { ownership: { kind: "ownerless" } },
      ctx,
    );
    console.log(`已从 Entry #${turn1AnswerId} 分叉出子会话 Conversation #${forked.id}`);
  } finally {
    await h2.close(ctx);
    console.log("web-pod-2 已关闭并释放 durable_leases 租约");
  }

  await pod1Pool.close();
  await pod2Pool.close();
  await pgPool?.end();
  console.log(`\n演练完成！所有数据已保留在 harness_id = '${HARNESS_ID}' 中，可直接用 psql 查询。`);
}

await main();
