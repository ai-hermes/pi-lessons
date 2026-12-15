# `pi-durable-pg`

面向**多副本水平扩容 Web Server** 设计的 PostgreSQL `Storage` 后端，适配 [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) (`1.8.0`)。

完整实现上游 `Storage` 契约，通过 `@earendil-works/pi-durable/testing` 官方全部 32 项一致性测试，并在 **PGlite**（内存 WASM PostgreSQL）和 **真实 PostgreSQL 17** 上验证多会话并行与租约防脑裂接管。

## 核心特性

- **任意水平扩容的多会话共享单套表**：所有业务表均以 `(harness_id, ...)` 为联合主键与索引前导列，成千上万个独立会话（各自拥有独立的 `ROOT_CONVERSATION_ID = 1` 与 ID 水位）共享同一个 PostgreSQL schema，可在多个无状态 Web Server 副本上 **100% 并行执行、零锁竞争**。
- **零空闲连接占用的会话级租约锁（`durable_leases` + `fencing_token`）**：
  - 锁粒度下沉到单个 `harness_id`（即单个会话/任务空间），不再使用绑定长连接的整库 session advisory lock。
  - 基于 PostgreSQL 服务端时钟（`CLOCK_TIMESTAMP()`）计算租约过期时间，杜绝多副本时钟漂移；副本宕机后租约过期即可被其他副本自动接管并断点续跑。
  - 每次 `commit()` 事务首条语句原子校验 `owner_id + fencing_token` 并续期，拦截僵尸副本恢复后的脑裂写入（`PostgresStorageLeaseLostError`）；心跳和释放租约也校验相同的所有权组合。
  - 正常关闭或初始化失败时只清空 owner（`owner_id = ''`）并令租约立即过期，**保留租约行及 generation**；下次获取继续递增 token，避免关闭重开造成 ABA。不要清理已释放/过期的租约行，否则会丢失 generation 历史。
  - 从删除租约行的旧版本升级时，应先停掉所有旧 writer 再启动新版本，避免混跑期间旧实例仍删除 generation 或只按 token 写入；无需修改表结构。
  - 等待大模型流式输出或任务休眠期间**不占用任何 PostgreSQL 连接**，天然兼容 PgBouncer / 云数据库事务级连接池。
- **批量原子提交**：预先批量读取状态（`ANY($2::bigint[])`）+ 内存校验 + 单事务 `jsonb_to_recordset` 批量写入，写入 1,000 条记录仅需常数条（6 条）SQL。
- **一致性快照读**：`document(id, at)` 在 `REPEATABLE READ READ ONLY` 快照事务内还原 `base` 快照与 Chord `delta` 增量；支持 `openReadOnly` 只读视图与跨连接 `LISTEN`/`NOTIFY`。

## 多副本 Web Server 快速开始

在每个 Web Server 副本启动时创建一个共享的 `PostgresStoragePool`（底层共享同一个 `pg.Pool`），按请求的会话 ID（`harnessId`）打开对应的 `Harness`；单个会话 `close()` 时仅释放该会话在 `durable_leases` 中的租约（保留行及 token），不会关闭共享连接池：

```ts
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createPostgresStoragePool } from "pi-durable-pg";

// 1. 副本启动时初始化一次共享存储池（每个 Pod 一个 pg.Pool）
const storagePool = await createPostgresStoragePool(process.env.DATABASE_URL!, {
  schema: "public",
  ownerId: process.env.POD_NAME ?? "web-pod-1",
  leaseDurationMs: 30_000,
  notify: { channel: "pi_durable_commits" },
});

// 2. 处理某个用户会话请求（不同 sessionId 在任意副本上完全并行；同一 sessionId 自动租约互斥）
export async function runSessionTurn(sessionId: string, prompt: string) {
  const storage = await storagePool.open(sessionId, { lockTimeoutMs: 5_000 });
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "openai", modelId: "gpt-5" } },
    });
    const sub = await root.submit({ type: "input", content: prompt }, BACKGROUND_CONTEXT);
    return await sub.wait(BACKGROUND_CONTEXT);
  } finally {
    // 仅释放该 sessionId 的租约，共享 pg.Pool 保持活跃
    await harness.close(BACKGROUND_CONTEXT);
  }
}

// 3. 任意副本无锁只读查询会话历史（即使该会话正在另一副本运行）
export async function getSessionReader(sessionId: string) {
  return storagePool.openReadOnly(sessionId);
}
```

单实例脚本或内存测试也可直接使用 `openPostgresStorage(url, { harnessId })` 或 `openPGliteStorage(db, { harnessId })`（不传 `harnessId` 时默认为 `"default"`）。

## Schema & ER Diagram

初始化 SQL 位于 [`migrations/001_init.sql`](./migrations/001_init.sql)。默认在首次 `open()` 时自动执行迁移（同一连接池内自动缓存去重）；如需在部署阶段通过 `psql` 或外部迁移工具统一初始化，可传入 `{ autoMigrate: false }`。

> 表间不设物理外键约束，所有关联均为同一 `harness_id` 分区内的逻辑引用，以支持乱序批量原子提交。

![PostgreSQL Schema & ER Diagram](./docs/er-diagram.png)

## Examples

`examples/` 目录下提供了两个零额外依赖、可直接运行的示例：

- [`examples/harness-demo.ts`](./examples/harness-demo.ts)：演示通过 `PostgresStoragePool` 并行运行多个 `Harness` 会话（`pnpm demo`）。
- [`examples/multi-replica-server.ts`](./examples/multi-replica-server.ts)：完整的 **HTTP Server → 路由 Handler → 业务归属表 `user_sessions` 鉴权 → `PostgresStoragePool` → `Harness`** 链路示例，包含共享 `pg.Pool`、抢租约写路径、`openReadOnly` 无锁历史查询、`409` / `503` 并发错误映射与优雅退出。

### 运行多副本 Web Server 示例

1. **单机免 PG 试跑（默认使用内存 PGlite）**：

```bash
pnpm exec tsx examples/multi-replica-server.ts
```

2. **双副本跨 Pod 切换模拟（连接同一个 PostgreSQL）**：

```bash
# 终端 1：启动 Pod 1
DATABASE_URL=postgres://pi:pi@localhost:55432/pi_durable POD_NAME=web-pod-1 PORT=3001 \
  pnpm exec tsx examples/multi-replica-server.ts

# 终端 2：启动 Pod 2
DATABASE_URL=postgres://pi:pi@localhost:55432/pi_durable POD_NAME=web-pod-2 PORT=3002 \
  pnpm exec tsx examples/multi-replica-server.ts
```

3. **接口联调（Pod 1 创建并首轮对话 → Pod 2 无缝续接 → 任意 Pod 无锁读历史）**：

```bash
# 1) 在 Pod 1 创建会话窗口
curl -s -X POST http://localhost:3001/api/sessions \
  -H "x-user-id: zhang" -H "content-type: application/json" \
  -d '{"title":"代码排障"}'

# 2) 第 1 轮对话（落到 Pod 1）
curl -s -X POST http://localhost:3001/api/sessions/<sessionId>/messages \
  -H "x-user-id: zhang" -H "content-type: application/json" \
  -d '{"prompt":"帮我分析报错日志","requestId":"req-1"}'

# 3) 第 2 轮对话（切到 Pod 2，自动加载第 1 轮上下文续跑）
curl -s -X POST http://localhost:3002/api/sessions/<sessionId>/messages \
  -H "x-user-id: zhang" -H "content-type: application/json" \
  -d '{"prompt":"把刚才那个 bug 修掉","requestId":"req-2"}'

# 4) 无锁只读拉取历史（不抢占 durable_leases 租约）
curl -s http://localhost:3002/api/sessions/<sessionId>/messages -H "x-user-id: zhang"
```

## Development & Testing

```bash
pnpm install
pnpm typecheck
pnpm build

# 1. 在 PGlite 上运行官方 32 项一致性套件 + 多副本租约/隔离测试 + 跨副本 Harness E2E 测试
pnpm test

# 2. 通过 Docker / Kiri 在真实 PostgreSQL 17 上运行一致性套件 + 多连接池并发租约/Fencing/NOTIFY 测试
~/.kiri/bin/docker compose up -d --wait
DATABASE_URL=postgres://pi:pi@localhost:55432/pi_durable pnpm test:pg
~/.kiri/bin/docker compose down
```

### 在 `psql` 中查看多会话数据与租约状态

```bash
DATABASE_URL=postgres://pi:pi@localhost:55432/pi_durable pnpm demo
~/.kiri/bin/docker exec -it pi-durable-pg-storage psql -U pi -d pi_durable
```

```sql
SELECT harness_id, owner_id, fencing_token, expires_at FROM durable_leases;
SELECT harness_id, next_id, next_seq FROM durable_metadata ORDER BY harness_id;
SELECT harness_id, id, conversation_id, commit_seq, record->>'kind' AS kind FROM entries ORDER BY harness_id, id;
SELECT harness_id, id, kind, status, abort_requested FROM tasks ORDER BY harness_id, id;
```
