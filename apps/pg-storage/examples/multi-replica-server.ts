/**
 * 多副本 Web Server 接入 `pi-durable-pg` 完整示例（零额外依赖，直接可运行）
 *
 * 演示完整链路：
 *   HTTP Server -> 路由 Handler -> 业务鉴权 (user_sessions) -> PostgresStoragePool -> Harness
 *
 * 快速启动（默认使用内存 PGlite，无需外部 PG）：
 *   npx tsx examples/multi-replica-server.ts
 *
 * 多副本模拟（连接同一个 PostgreSQL，开两个终端分别启动 Pod 1 / Pod 2）：
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres POD_NAME=web-pod-1 PORT=3001 npx tsx examples/multi-replica-server.ts
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres POD_NAME=web-pod-2 PORT=3002 npx tsx examples/multi-replica-server.ts
 *
 * 调试请求示例：
 *   # 1) 创建会话窗口（在 Pod 1）
 *   curl -s -X POST http://localhost:3001/api/sessions \
 *     -H "x-user-id: zhang" -H "content-type: application/json" \
 *     -d '{"title":"代码排障"}'
 *
 *   # 2) 第 1 轮对话（打到 Pod 1）
 *   curl -s -X POST http://localhost:3001/api/sessions/<sessionId>/messages \
 *     -H "x-user-id: zhang" -H "content-type: application/json" \
 *     -d '{"prompt":"帮我分析报错日志","requestId":"req-1"}'
 *
 *   # 3) 第 2 轮对话（切到 Pod 2，自动续接上下文）
 *   curl -s -X POST http://localhost:3002/api/sessions/<sessionId>/messages \
 *     -H "x-user-id: zhang" -H "content-type: application/json" \
 *     -d '{"prompt":"把刚才那个 bug 修掉","requestId":"req-2"}'
 *
 *   # 4) 无锁只读拉取历史（任意 Pod，不抢租约）
 *   curl -s http://localhost:3002/api/sessions/<sessionId>/messages -H "x-user-id: zhang"
 */

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import {
  createPostgresStoragePool,
  createStoragePoolFromDriver,
  fromPGlite,
  PostgresStorageLeaseLostError,
  PostgresStorageLocked,
  type PgExecutor,
  type PostgresStoragePool,
} from "../src/index";
import { createExampleModels } from "./models";

const ctx = BACKGROUND_CONTEXT;
const PORT = Number(process.env.PORT ?? 3001);
const POD_NAME = process.env.POD_NAME ?? `web-pod-${PORT}`;
const SCHEMA = process.env.PG_SCHEMA ?? "public";
const ROOT_CONVERSATION_ID = 1 as ConversationId;

// ============================================================================
// 1. 模型初始化（配置 .env 中的 DEEPSEEK_API_KEY 自动用真实 DeepSeek，否则用本地 Mock）
// ============================================================================
function getModelsForRequest(podName: string, sessionId: string) {
  return createExampleModels(
    (lastText, count) => `[${podName} | ${sessionId}] 已处理（当前共 ${count} 条上下文）：${lastText}`,
  );
}

// ============================================================================
// 2. 进程级数据库与存储池初始化（每个 Pod 启动时执行一次）
// ============================================================================
interface AppStorage {
  readonly mode: "postgres" | "pglite";
  readonly bizDb: PgExecutor;
  readonly storagePool: PostgresStoragePool;
  close(): Promise<void>;
}

async function initAppStorage(): Promise<AppStorage> {
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl) {
    // 生产模式：业务表与 pi-durable-pg 共用同一个 pg.Pool
    const pgPool = new Pool({ connectionString: databaseUrl, max: 20 });
    const storagePool = await createPostgresStoragePool(pgPool, {
      schema: SCHEMA,
      ownerId: POD_NAME, // 写入 durable_leases.owner_id 便于线上排障
      leaseDurationMs: 30_000,
      autoMigrate: process.env.PG_AUTO_MIGRATE === "true",
      notify: { channel: "pi_durable_commits" },
    });
    const bizDb: PgExecutor = {
      async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        const res = await pgPool.query(sql, params as unknown[] | undefined);
        return { rows: res.rows as R[] };
      },
    };
    await ensureBusinessTables(bizDb);
    return {
      mode: "postgres",
      bizDb,
      storagePool,
      async close() {
        await storagePool.close();
        await pgPool.end();
      },
    };
  }

  // 本地免配置模式：使用内存 PGlite
  const pglite = new PGlite();
  const driver = fromPGlite(pglite, { ownsDb: true });
  const storagePool = createStoragePoolFromDriver(driver, {
    schema: SCHEMA,
    ownerId: POD_NAME,
    leaseDurationMs: 30_000,
  });
  await ensureBusinessTables(driver.reader);
  return {
    mode: "pglite",
    bizDb: driver.reader,
    storagePool,
    close: () => storagePool.close(),
  };
}

async function ensureBusinessTables(db: PgExecutor): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      harness_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function assertSessionOwner(
  db: PgExecutor,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const res = await db.query<{ ok: number }>(
    `SELECT 1 AS ok FROM user_sessions WHERE harness_id = $1 AND user_id = $2`,
    [sessionId, userId],
  );
  return res.rows.length === 1;
}

// ============================================================================
// 3. HTTP 工具函数与业务 Handler
// ============================================================================
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw.length > 0 ? JSON.parse(raw) : {}) as T;
}

function requireUserId(req: IncomingMessage, res: ServerResponse): string | undefined {
  const userId = req.headers["x-user-id"];
  if (typeof userId !== "string" || userId.trim().length === 0) {
    sendJson(res, 401, { error: "Missing x-user-id header" });
    return undefined;
  }
  return userId.trim();
}

/** POST /api/sessions —— 创建新聊天窗口（只落业务归属表，不提前抢租约） */
async function handleCreateSession(
  app: AppStorage,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const { title = "新对话" } = await readJson<{ title?: string }>(req);
  const sessionId = `sess_${randomUUID()}`;

  await app.bizDb.query(
    `INSERT INTO user_sessions (harness_id, user_id, title) VALUES ($1, $2, $3)`,
    [sessionId, userId, title],
  );
  sendJson(res, 201, { pod: POD_NAME, sessionId, title });
}

/** POST /api/sessions/:sessionId/messages —— 写路径：鉴权 -> 抢租约 -> Harness -> 放租约 */
async function handleSendMessage(
  app: AppStorage,
  sessionId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const userId = requireUserId(req, res);
  if (!userId) return;

  if (!(await assertSessionOwner(app.bizDb, userId, sessionId))) {
    sendJson(res, 403, { error: "Forbidden: session does not belong to current user" });
    return;
  }

  const { prompt, requestId } = await readJson<{ prompt?: string; requestId?: string }>(req);
  if (!prompt || prompt.trim().length === 0) {
    sendJson(res, 400, { error: "Missing prompt" });
    return;
  }

  let harness: Harness | undefined;
  try {
    // 1) 按 sessionId（harness_id）抢单写者租约；不同窗口完全并行，同窗口并发最多等 5 秒
    const storage = await app.storagePool.open(sessionId, { lockTimeoutMs: 5_000 });

    // 2) 打开 pi-durable Harness，绑定模型与注册表（配置 DEEPSEEK_API_KEY 时自动调用 DeepSeek）
    const modelSetup = getModelsForRequest(POD_NAME, sessionId);
    harness = await Harness.open(
      storage,
      {
        models: modelSetup.models,
        registry: createRegistry(),
      },
      ctx,
    );

    // 3) 获取或初始化根会话（该 harness_id 内固定 id = 1），提交用户输入并等待完成
    const root = await harness.root(ctx, {
      agent: { model: { provider: modelSetup.provider, modelId: modelSetup.modelId } },
    });
    const sub = await root.submit(
      { type: "input", content: prompt, ...(requestId ? { requestId } : {}) },
      ctx,
    );
    const settled = await sub.wait(ctx);

    if (settled.status === "done" && settled.type === "input") {
      const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
      sendJson(res, 200, { pod: POD_NAME, sessionId, status: "done", answer });
      return;
    }
    sendJson(res, 200, { pod: POD_NAME, sessionId, status: settled.status });
  } catch (err) {
    if (err instanceof PostgresStorageLocked) {
      sendJson(res, 409, { error: "上一轮正在其他副本或请求中生成，请稍后再试" });
      return;
    }
    if (err instanceof PostgresStorageLeaseLostError) {
      sendJson(res, 503, { error: "会话租约已转移，写入已被 fencing_token 拦截，请重试" });
      return;
    }
    throw err;
  } finally {
    // 4) 仅释放当前 sessionId 的租约行；底层共享 pg.Pool 保持活跃
    await harness?.close(ctx);
  }
}

/** GET /api/sessions/:sessionId/messages —— 无锁只读路径（不抢 durable_leases） */
async function handleGetHistory(
  app: AppStorage,
  sessionId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const userId = requireUserId(req, res);
  if (!userId) return;

  if (!(await assertSessionOwner(app.bizDb, userId, sessionId))) {
    sendJson(res, 403, { error: "Forbidden: session does not belong to current user" });
    return;
  }

  const reader = await app.storagePool.openReadOnly(sessionId);
  try {
    const root = await reader.conversation(ROOT_CONVERSATION_ID, ctx);
    if (!root) {
      sendJson(res, 200, { pod: POD_NAME, sessionId, entries: [], nextCursor: undefined });
      return;
    }
    const history = await reader.scanEntries(
      { conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
      50,
      undefined,
      ctx,
    );
    sendJson(res, 200, {
      pod: POD_NAME,
      sessionId,
      entries: history.items,
      nextCursor: history.next,
    });
  } finally {
    await reader.close(ctx);
  }
}

// ============================================================================
// 4. 路由分发、启动与优雅退出
// ============================================================================
async function main() {
  const app = await initAppStorage();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, pod: POD_NAME, mode: app.mode });
        return;
      }
      if (method === "POST" && url.pathname === "/api/sessions") {
        await handleCreateSession(app, req, res);
        return;
      }

      const msgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
      if (msgMatch) {
        const sessionId = decodeURIComponent(msgMatch[1]!);
        if (method === "POST") {
          await handleSendMessage(app, sessionId, req, res);
          return;
        }
        if (method === "GET") {
          await handleGetHistory(app, sessionId, req, res);
          return;
        }
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      console.error(`[${POD_NAME}] Unhandled error:`, err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : "Internal Server Error" });
      }
    }
  });

  server.listen(PORT, () => {
    console.log(
      `[${POD_NAME}] listening on http://localhost:${PORT} (storage=${app.mode}, schema=${SCHEMA})`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[${POD_NAME}] received ${signal}, shutting down...`);
    server.close();
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

await main();
