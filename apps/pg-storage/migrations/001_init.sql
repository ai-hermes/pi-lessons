-- ============================================================================
-- pi-durable-pg 初始化建表脚本（v1 - 多副本水平扩容版）
--
-- 核心设计：
-- 1. 多会话共享单套表：所有业务表均以 `harness_id`（对应一个独立的会话/任务空间）作为联合主键与索引前导列，
--    成千上万个 `Harness` 实例可共享同一个 PostgreSQL schema，无需为每个会话创建独立 schema。
-- 2. 无常驻连接占用的单写者租约锁（`durable_leases`）：
--    锁粒度细化到单个 `harness_id`，不同会话在多副本 Web Server 上 100% 并行执行；
--    同一会话通过 `expires_at`（基于 PG 服务端时钟）与单调递增的 `fencing_token` 实现崩溃自动接管与防脑裂，
--    空闲或等待大模型流式返回期间不占用任何 PostgreSQL 连接池连接。
-- 3. 迁移版本记录表 `durable_schema` 由 `src/migrations.ts` 在执行迁移前自动创建和维护。
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. durable_leases：会话级单写者租约与防脑裂（Fencing）表
--    每个活跃可写的 `harness_id` 在此表持有一行租约；抢占或过期接管时 `fencing_token` 单调递增。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS durable_leases (
  harness_id TEXT PRIMARY KEY,                          -- 会话/Harness 分区 ID
  owner_id TEXT NOT NULL,                               -- 当前持有租约的实例标识（如 pod/UUID）
  fencing_token BIGINT NOT NULL,                        -- 单调递增护栏令牌，每次 commit 事务内必须校验匹配
  expires_at TIMESTAMPTZ NOT NULL,                      -- 租约过期时间（统一由 PG CLOCK_TIMESTAMP() 计算，避免节点时钟漂移）
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()         -- 最近一次获取或心跳续租时间
);

-- ----------------------------------------------------------------------------
-- 2. durable_metadata：每个 harness_id 的全局 ID 与提交序号水位表
--    维护该 harness_id 内部的自增 ID 水位与提交序号，用于重启或跨副本漂移后恢复单调递增。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS durable_metadata (
  harness_id TEXT PRIMARY KEY,                          -- 会话/Harness 分区 ID
  next_id BIGINT NOT NULL,                              -- 下一个可分配的记录 ID（初值 2，ID=1 保留给该会话的根会话）
  next_seq BIGINT NOT NULL                              -- 下一个可分配的提交序号（commit_seq，初值 1）
);

-- ----------------------------------------------------------------------------
-- 3. record_ids：每个 harness_id 内部的统一记录 ID 命名空间表
--    同一 harness_id 下的 5 类实体共享唯一 ID 空间，防止跨表撞号或串改实体类型。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS record_ids (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  id BIGINT NOT NULL,                                   -- 该 harness_id 内全局唯一的记录 ID
  record_type TEXT NOT NULL CHECK (                     -- 该 ID 归属的实体类型
    record_type IN ('conversation', 'entry', 'task', 'submission', 'document')
  ),
  PRIMARY KEY (harness_id, id)
);

-- ----------------------------------------------------------------------------
-- 4. conversations：会话表
--    存储每个 harness_id 下的根会话（id=1）及所有派生/分叉子会话。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  id BIGINT NOT NULL,                                   -- 会话 ID（每个 harness_id 的根会话固定为 1）
  owner_conversation_id BIGINT,                         -- 所属父会话 ID（可为空）
  owner_task_id BIGINT,                                 -- 所属父任务 ID（可为空）
  record JSONB NOT NULL,                                -- 完整的 ConversationRecord JSON
  PRIMARY KEY (harness_id, id)
);

-- 按父会话分页查询子会话
CREATE INDEX IF NOT EXISTS conversations_by_owner_conversation
  ON conversations (harness_id, owner_conversation_id, id);

-- 按父任务分页查询子会话
CREATE INDEX IF NOT EXISTS conversations_by_owner_task
  ON conversations (harness_id, owner_task_id, id);

-- ----------------------------------------------------------------------------
-- 5. entries：会话条目表（消息、工具调用、事件等不可变历史日志）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entries (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  id BIGINT NOT NULL,                                   -- 条目 ID
  conversation_id BIGINT NOT NULL,                      -- 所属会话 ID
  head BIGINT,                                          -- 分叉/历史链头指针（用于跨 fork 追溯祖先条目）
  commit_seq BIGINT NOT NULL,                           -- 写入该条目时对应的提交序号
  record JSONB NOT NULL,                                -- 完整的 EntryRecord JSON
  PRIMARY KEY (harness_id, id)
);

-- 按会话倒序扫描最新条目（最常用的会话历史读取路径）
CREATE INDEX IF NOT EXISTS entries_by_conversation
  ON entries (harness_id, conversation_id, id DESC);

-- 部分索引：仅索引带 head 指针的条目，加速深层 fork 历史的祖先链跳跃扫描
CREATE INDEX IF NOT EXISTS entry_heads_by_conversation
  ON entries (harness_id, conversation_id, id DESC)
  WHERE head IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 6. tasks：持久化任务表
--    记录 Agent 调度器管理的各类异步/后台/等待中/休眠中的任务状态。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  id BIGINT NOT NULL,                                   -- 任务 ID
  conversation_id BIGINT NOT NULL,                      -- 所属会话 ID
  kind TEXT NOT NULL,                                   -- 任务类型
  status TEXT NOT NULL CHECK (                          -- 任务生命周期状态
    status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')
  ),
  abort_requested BOOLEAN NOT NULL,                     -- 是否已请求中止
  background BOOLEAN NOT NULL,                          -- 是否为后台任务
  record JSONB NOT NULL,                                -- 完整的 TaskRecord JSON
  PRIMARY KEY (harness_id, id)
);

-- 按状态、会话、类型、中止标记、后台标记组合过滤并按 ID 分页扫描任务
CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks (harness_id, status, id);
CREATE INDEX IF NOT EXISTS tasks_by_conversation ON tasks (harness_id, conversation_id, id);
CREATE INDEX IF NOT EXISTS tasks_by_kind ON tasks (harness_id, kind, id);
CREATE INDEX IF NOT EXISTS tasks_by_abort_requested ON tasks (harness_id, abort_requested, id);
CREATE INDEX IF NOT EXISTS tasks_by_background ON tasks (harness_id, background, id);

-- ----------------------------------------------------------------------------
-- 7. submissions：外部输入/请求提交表
--    记录用户提交的输入、被动写入或续跑请求，支持基于 request_id 的幂等去重。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS submissions (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  id BIGINT NOT NULL,                                   -- 提交 ID
  conversation_id BIGINT NOT NULL,                      -- 所属会话 ID
  request_id TEXT,                                      -- 调用方传入的幂等请求 ID（可为空）
  status TEXT NOT NULL CHECK (                          -- 提交处理状态
    status IN ('queued', 'placed', 'done', 'unanswered')
  ),
  record JSONB NOT NULL,                                -- 完整的 SubmissionRecord JSON
  PRIMARY KEY (harness_id, id)
);

-- 按会话 + request_id 查找提交，用于幂等校验
CREATE INDEX IF NOT EXISTS submissions_by_request
  ON submissions (harness_id, conversation_id, request_id);

-- 按会话分页列出提交记录
CREATE INDEX IF NOT EXISTS submissions_by_conversation
  ON submissions (harness_id, conversation_id, id);

-- 按状态分页扫描待处理/进行中的提交
CREATE INDEX IF NOT EXISTS submissions_by_status
  ON submissions (harness_id, status, id);

-- ----------------------------------------------------------------------------
-- 8. documents：持久化文档元信息表
--    支持按逻辑地址（kind + scope + key）寻址、生命周期管理（创建/退役）及历史回溯。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS documents (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  id BIGINT NOT NULL,                                   -- 文档实例 ID
  kind TEXT NOT NULL,                                   -- 文档类型
  family SMALLINT NOT NULL CHECK (family IN (0, 1)),    -- 寻址族：0 = 无 key 的单例文档，1 = 带 key 的文档
  key_value TEXT NOT NULL,                              -- 文档 key（family = 0 时为空字符串）
  scope_kind TEXT NOT NULL CHECK (                      -- 作用域类型
    scope_kind IN ('session', 'conversation', 'task')
  ),
  owner_id BIGINT NOT NULL,                             -- 作用域归属 ID（session 为 0，其余为 conversation_id / task_id）
  created_at BIGINT NOT NULL,                           -- 创建时的 commit_seq（生命周期左闭端点）
  retired_at BIGINT,                                    -- 退役时的 commit_seq（生命周期右开端点；NULL 表示当前仍存活）
  record JSONB NOT NULL,                                -- 完整的 DocumentRecord JSON
  PRIMARY KEY (harness_id, id)
);

-- 按逻辑地址查找当前或指定历史时刻（at）对应的文档实例
CREATE INDEX IF NOT EXISTS documents_by_address
  ON documents (harness_id, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);

-- 按作用域扫描文档列表
CREATE INDEX IF NOT EXISTS documents_by_scope
  ON documents (harness_id, scope_kind, owner_id, id);

-- 按作用域 + 文档类型扫描文档列表
CREATE INDEX IF NOT EXISTS documents_by_scope_kind
  ON documents (harness_id, scope_kind, owner_id, kind, id);

-- ----------------------------------------------------------------------------
-- 9. document_revisions：文档版本与增量修订表
--    采用“基准快照（base）+ Chord 增量补丁（delta）”方式存储文档内容，支持按 commit_seq 还原历史版本。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_revisions (
  harness_id TEXT NOT NULL,                             -- 会话/Harness 分区 ID
  document_id BIGINT NOT NULL,                          -- 所属文档 ID
  seq BIGINT NOT NULL,                                  -- 本次修订对应的 commit_seq
  kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')), -- 修订类型：base = 完整快照，delta = Chord 增量操作数组
  version INTEGER NOT NULL,                             -- 文档 schema/格式版本号
  content JSONB NOT NULL,                               -- base 时为完整文档 JSON；delta 时为 Chord Op[] JSON
  PRIMARY KEY (harness_id, document_id, seq)            -- 同一文档在同一 commit_seq 下至多一条修订
);

-- 快速定位小于等于目标 seq 的最近一次 base 快照，再顺序回放其后的 delta
CREATE INDEX IF NOT EXISTS document_revisions_by_kind
  ON document_revisions (harness_id, document_id, kind, seq DESC);
