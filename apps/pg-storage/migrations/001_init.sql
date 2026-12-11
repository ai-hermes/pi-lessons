-- ============================================================================
-- @pi-durable/pg-storage 初始化建表脚本（v1）
--
-- 说明：
-- 1. 通过 `applyPgMigrations` 执行时，会在事务内先执行 `SET LOCAL search_path TO <schema>`，
--    因此本文件不硬编码 schema 名；也可直接通过 `psql -f migrations/001_init.sql` 在目标 schema 下执行。
-- 2. 多实例/多租户隔离默认采用 PostgreSQL schema 隔离；如未来需要在同一个 schema 内通过表前缀
--    区分多套表，只需为本文件中的表名/索引名以及 `src/schema.ts` 中的 `TABLE_NAMES` 加上统一前缀。
-- 3. 迁移版本记录表 `durable_schema` 由 `src/migrations.ts` 在执行迁移前自动创建和维护。
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. durable_metadata：全局元数据表（单行表）
--    维护全局自增 ID 水位与提交序号，用于崩溃重启后恢复单调递增的 ID/seq。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS durable_metadata (
  singleton SMALLINT PRIMARY KEY CHECK (singleton = 1), -- 固定为 1，约束全表仅有一行
  next_id BIGINT NOT NULL,                              -- 下一个可分配的全局记录 ID（ID=1 保留给根会话）
  next_seq BIGINT NOT NULL                              -- 下一个可分配的全局提交序号（commit_seq）
);

-- 初始化元数据行：next_id 从 2 开始（1 预留给 ROOT_CONVERSATION_ID），next_seq 从 1 开始
INSERT INTO durable_metadata (singleton, next_id, next_seq)
VALUES (1, 2, 1)
ON CONFLICT (singleton) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 2. record_ids：全局记录 ID 命名空间表
--    所有实体（会话/条目/任务/提交/文档）共享同一套全局唯一 ID，防止跨表 ID 冲突或篡改类型。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS record_ids (
  id BIGINT PRIMARY KEY,                                -- 全局唯一记录 ID
  record_type TEXT NOT NULL CHECK (                     -- 该 ID 归属的实体类型
    record_type IN ('conversation', 'entry', 'task', 'submission', 'document')
  )
);

-- ----------------------------------------------------------------------------
-- 3. conversations：会话表
--    存储根会话及所有子会话（如子任务/分叉派生出的会话）的归属关系与完整记录。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  id BIGINT PRIMARY KEY,                                -- 会话 ID（根会话固定为 1）
  owner_conversation_id BIGINT,                         -- 所属父会话 ID（可为空）
  owner_task_id BIGINT,                                 -- 所属父任务 ID（可为空）
  record JSONB NOT NULL                                 -- 完整的 ConversationRecord JSON
);

-- 按父会话分页查询子会话
CREATE INDEX IF NOT EXISTS conversations_by_owner_conversation
  ON conversations (owner_conversation_id, id);

-- 按父任务分页查询子会话
CREATE INDEX IF NOT EXISTS conversations_by_owner_task
  ON conversations (owner_task_id, id);

-- ----------------------------------------------------------------------------
-- 4. entries：会话条目表（消息、工具调用、事件等不可变历史日志）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entries (
  id BIGINT PRIMARY KEY,                                -- 条目 ID
  conversation_id BIGINT NOT NULL,                      -- 所属会话 ID
  head BIGINT,                                          -- 分叉/历史链头指针（用于跨 fork 追溯祖先条目）
  commit_seq BIGINT NOT NULL,                           -- 写入该条目时对应的全局提交序号
  record JSONB NOT NULL                                 -- 完整的 EntryRecord JSON
);

-- 按会话倒序扫描最新条目（最常用的会话历史读取路径）
CREATE INDEX IF NOT EXISTS entries_by_conversation
  ON entries (conversation_id, id DESC);

-- 部分索引：仅索引带 head 指针的条目，加速深层 fork 历史的祖先链跳跃扫描
CREATE INDEX IF NOT EXISTS entry_heads_by_conversation
  ON entries (conversation_id, id DESC)
  WHERE head IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. tasks：持久化任务表
--    记录 Agent 调度器管理的各类异步/后台/等待中/休眠中的任务状态。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
  id BIGINT PRIMARY KEY,                                -- 任务 ID
  conversation_id BIGINT NOT NULL,                      -- 所属会话 ID
  kind TEXT NOT NULL,                                   -- 任务类型（由上层业务/Harness 定义）
  status TEXT NOT NULL CHECK (                          -- 任务生命周期状态
    status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')
  ),
  abort_requested BOOLEAN NOT NULL,                     -- 是否已请求中止
  background BOOLEAN NOT NULL,                          -- 是否为后台任务
  record JSONB NOT NULL                                 -- 完整的 TaskRecord JSON
);

-- 按状态、会话、类型、中止标记、后台标记组合过滤并按 ID 分页扫描任务
CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks (status, id);
CREATE INDEX IF NOT EXISTS tasks_by_conversation ON tasks (conversation_id, id);
CREATE INDEX IF NOT EXISTS tasks_by_kind ON tasks (kind, id);
CREATE INDEX IF NOT EXISTS tasks_by_abort_requested ON tasks (abort_requested, id);
CREATE INDEX IF NOT EXISTS tasks_by_background ON tasks (background, id);

-- ----------------------------------------------------------------------------
-- 6. submissions：外部输入/请求提交表
--    记录用户提交的输入、被动写入或续跑请求，支持基于 request_id 的幂等去重。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS submissions (
  id BIGINT PRIMARY KEY,                                -- 提交 ID
  conversation_id BIGINT NOT NULL,                      -- 所属会话 ID
  request_id TEXT,                                      -- 调用方传入的幂等请求 ID（可为空）
  status TEXT NOT NULL CHECK (                          -- 提交处理状态
    status IN ('queued', 'placed', 'done', 'unanswered')
  ),
  record JSONB NOT NULL                                 -- 完整的 SubmissionRecord JSON
);

-- 按会话 + request_id 查找提交，用于幂等校验
CREATE INDEX IF NOT EXISTS submissions_by_request
  ON submissions (conversation_id, request_id);

-- 按会话分页列出提交记录
CREATE INDEX IF NOT EXISTS submissions_by_conversation
  ON submissions (conversation_id, id);

-- 按状态分页扫描待处理/进行中的提交
CREATE INDEX IF NOT EXISTS submissions_by_status
  ON submissions (status, id);

-- ----------------------------------------------------------------------------
-- 7. documents：持久化文档元信息表
--    支持按逻辑地址（kind + scope + key）寻址、生命周期管理（创建/退役）及历史回溯。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS documents (
  id BIGINT PRIMARY KEY,                                -- 文档实例 ID（同一逻辑地址可经历多个生命周期实例）
  kind TEXT NOT NULL,                                   -- 文档类型
  family SMALLINT NOT NULL CHECK (family IN (0, 1)),    -- 寻址族：0 = 无 key 的单例文档，1 = 带 key 的文档
  key_value TEXT NOT NULL,                              -- 文档 key（family = 0 时为空字符串）
  scope_kind TEXT NOT NULL CHECK (                      -- 作用域类型
    scope_kind IN ('session', 'conversation', 'task')
  ),
  owner_id BIGINT NOT NULL,                             -- 作用域归属 ID（session 为 0，其余为 conversation_id / task_id）
  created_at BIGINT NOT NULL,                           -- 创建时的 commit_seq（生命周期左闭端点）
  retired_at BIGINT,                                    -- 退役时的 commit_seq（生命周期右开端点；NULL 表示当前仍存活）
  record JSONB NOT NULL                                 -- 完整的 DocumentRecord JSON
);

-- 按逻辑地址查找当前或指定历史时刻（at）对应的文档实例
CREATE INDEX IF NOT EXISTS documents_by_address
  ON documents (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);

-- 按作用域扫描文档列表
CREATE INDEX IF NOT EXISTS documents_by_scope
  ON documents (scope_kind, owner_id, id);

-- 按作用域 + 文档类型扫描文档列表
CREATE INDEX IF NOT EXISTS documents_by_scope_kind
  ON documents (scope_kind, owner_id, kind, id);

-- ----------------------------------------------------------------------------
-- 8. document_revisions：文档版本与增量修订表
--    采用“基准快照（base）+ Chord 增量补丁（delta）”方式存储文档内容，支持按 commit_seq 还原历史版本。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_revisions (
  document_id BIGINT NOT NULL,                          -- 所属文档 ID
  seq BIGINT NOT NULL,                                  -- 本次修订对应的 commit_seq
  kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')), -- 修订类型：base = 完整快照，delta = Chord 增量操作数组
  version INTEGER NOT NULL,                             -- 文档 schema/格式版本号
  content JSONB NOT NULL,                               -- base 时为完整文档 JSON；delta 时为 Chord Op[] JSON
  PRIMARY KEY (document_id, seq)                        -- 同一文档在同一 commit_seq 下至多一条修订
);

-- 快速定位小于等于目标 seq 的最近一次 base 快照，再顺序回放其后的 delta
CREATE INDEX IF NOT EXISTS document_revisions_by_kind
  ON document_revisions (document_id, kind, seq DESC);
