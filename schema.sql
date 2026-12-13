-- ============================================================
-- 日记姬 — D1 数据库 Schema
-- 部署命令：
--   npx wrangler d1 execute diary-db --file=schema.sql
-- ============================================================

-- 日记主表
CREATE TABLE IF NOT EXISTS entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     BIGINT  NOT NULL,                    -- Telegram 用户 ID
  date        TEXT    NOT NULL,                    -- YYYY-MM-DD
  content     TEXT    NOT NULL,                    -- 日记正文
  mood        TEXT,                                -- 心情标签 (对应 MOODS 的 key)
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, date)                            -- 每人每天仅一篇
);

-- 全文搜索索引
CREATE INDEX IF NOT EXISTS idx_entries_user_date ON entries(user_id, date);
CREATE INDEX IF NOT EXISTS idx_entries_user_mood ON entries(user_id, mood);

-- 标签表（全局标签注册表）
CREATE TABLE IF NOT EXISTS tags (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE,              -- 标签名（如 "张三"、"北京"、"工作会议"）
  created_by  BIGINT  NOT NULL,                     -- 创建者 user_id
  usage_count INTEGER NOT NULL DEFAULT 0,           -- 被使用次数（所有用户合计）
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tags_name ON tags(name);

-- 日记-标签关联表
CREATE TABLE IF NOT EXISTS entry_tags (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    INTEGER NOT NULL,
  tag_id      INTEGER NOT NULL,
  user_id     BIGINT  NOT NULL,                     -- 冗余字段，方便按用户查标签
  source      TEXT    NOT NULL DEFAULT 'manual',    -- 'manual' | 'ai'
  write_seq   INTEGER NOT NULL DEFAULT 0,           -- 当天多次追加写入的批次序号
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(entry_id, tag_id),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id)   REFERENCES tags(id)   ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_entry_tags_entry ON entry_tags(entry_id);
CREATE INDEX IF NOT EXISTS idx_entry_tags_user  ON entry_tags(user_id);
CREATE INDEX IF NOT EXISTS idx_entry_tags_tag   ON entry_tags(tag_id);

-- LLM 分析缓存表（未来使用）
CREATE TABLE IF NOT EXISTS analysis_cache (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     BIGINT  NOT NULL,
  scope       TEXT    NOT NULL,                    -- YYYY-MM-DD 或 YYYY-MM
  analysis    TEXT    NOT NULL,                    -- LLM 返回的分析结果 JSON
  model       TEXT    NOT NULL,                    -- 使用的模型名
  tokens      INTEGER DEFAULT 0,                   -- 消耗的 token 数
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, scope)
);

-- 逐篇心理分析缓存表（每次写日记/追加日记自动提取）
CREATE TABLE IF NOT EXISTS entry_insights (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    INTEGER NOT NULL UNIQUE,
  user_id     BIGINT  NOT NULL,
  date        TEXT    NOT NULL,                    -- YYYY-MM-DD
  -- 从单篇日记中提取的结构化数据
  people      TEXT    DEFAULT '[]',                -- [{name,role,mention_type}]
  emotions    TEXT    DEFAULT '[]',                -- [{emotion,intensity,cause}]
  events      TEXT    DEFAULT '[]',                -- [{date,summary}] 单篇核心事件
  triads      TEXT    DEFAULT '[]',                -- P-O-X 三元组
  dissonances TEXT    DEFAULT '[]',                -- 认知失调事件
  abx         TEXT    DEFAULT '[]',                -- 纽科姆 A-B-X
  person_relations TEXT DEFAULT '[]',              -- 人物之间关系边
  key_observations TEXT DEFAULT '[]',              -- 关键心理观察
  raw_json    TEXT    NOT NULL,                    -- AI 完整返回 JSON
  model       TEXT    NOT NULL,
  tokens      INTEGER DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ei_user ON entry_insights(user_id);
CREATE INDEX IF NOT EXISTS idx_ei_date ON entry_insights(date);

-- 每日提问表（AI 根据日记生成的个性化问题）
CREATE TABLE IF NOT EXISTS daily_questions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     BIGINT  NOT NULL,
  date        TEXT    NOT NULL,                     -- 生成日期 YYYY-MM-DD
  question    TEXT    NOT NULL,                     -- 问题文本
  context     TEXT,                                 -- 关联的日记日期（逗号分隔）
  asked       INTEGER NOT NULL DEFAULT 0,           -- 是否已发送过
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_dq_user_date ON daily_questions(user_id, date);
CREATE INDEX IF NOT EXISTS idx_dq_user_asked ON daily_questions(user_id, asked);

-- 提醒设置表（未来扩展）
CREATE TABLE IF NOT EXISTS reminder_settings (
  user_id     BIGINT  PRIMARY KEY,
  enabled     INTEGER NOT NULL DEFAULT 1,          -- 是否开启提醒
  hour        INTEGER NOT NULL DEFAULT 21,         -- 提醒时间（UTC+8 小时）
  timezone    TEXT    NOT NULL DEFAULT '+08:00',   -- 时区
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 对话式日记会话表
CREATE TABLE IF NOT EXISTS diary_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     BIGINT  NOT NULL,
  state       TEXT    NOT NULL DEFAULT 'greeting',  -- greeting | chatting | confirming
  round       INTEGER NOT NULL DEFAULT 0,           -- 当前对话轮数
  context     TEXT,                                  -- JSON: draft, detected_mood 等
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id)
);
CREATE INDEX IF NOT EXISTS idx_ds_user ON diary_sessions(user_id);

-- 对话消息表
CREATE TABLE IF NOT EXISTS diary_chat_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL,
  role        TEXT    NOT NULL,                     -- 'user' | 'bot'
  content     TEXT    NOT NULL,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (session_id) REFERENCES diary_sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_dcm_session ON diary_chat_messages(session_id);

-- 生成书籍缓存表（日记→小说/诗集）
CREATE TABLE IF NOT EXISTS generated_books (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     BIGINT  NOT NULL,
  mode        TEXT    NOT NULL,                        -- 'autobio' | 'poetry' | 'fiction'
  style       TEXT,                                    -- 风格参数
  date_range  TEXT,                                    -- 日记范围描述
  title       TEXT,                                    -- 书名/标题
  content     TEXT    NOT NULL,                        -- 生成内容
  entry_count INTEGER NOT NULL DEFAULT 0,              -- 使用的日记篇数
  tokens      INTEGER DEFAULT 0,                       -- 消耗的 token 数
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_gb_user ON generated_books(user_id);

-- RAG 长期记忆表（从日记中提取关键信息，用于后续检索增强）
CREATE TABLE IF NOT EXISTS entry_memories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    INTEGER NOT NULL UNIQUE,
  user_id     BIGINT  NOT NULL,
  date        TEXT    NOT NULL,                    -- 日记日期 YYYY-MM-DD
  facts       TEXT    NOT NULL,                    -- JSON 数组：提取的记忆片段
  people      TEXT    DEFAULT '[]',                -- JSON 数组：提到的人物
  events      TEXT    DEFAULT '[]',                -- JSON 数组：关键事件
  topics      TEXT    DEFAULT '[]',                -- JSON 数组：主题标签
  emotions    TEXT    DEFAULT '[]',                -- JSON 数组：情绪细节（比 mood 更细粒度）
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_em_user ON entry_memories(user_id);
CREATE INDEX IF NOT EXISTS idx_em_date ON entry_memories(date);

-- 人物档案表（从日记中提取每一个人物，建立独立档案）
CREATE TABLE IF NOT EXISTS person_profiles (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       BIGINT  NOT NULL,
  name          TEXT    NOT NULL,                    -- 人物名称（主要称呼）
  aliases       TEXT    DEFAULT '[]',                -- JSON 数组：别名/曾用称呼
  relationship  TEXT    DEFAULT '',                   -- 关系描述（如"大学室友""同事""妈妈"）
  traits        TEXT    DEFAULT '[]',                -- JSON 数组：性格特征
  key_facts     TEXT    DEFAULT '[]',                -- JSON 数组：关键信息
  interactions  TEXT    DEFAULT '[]',                -- JSON 数组：[{date,summary,mood}]
  first_seen    TEXT    NOT NULL,                    -- 首次出现在日记中的日期
  last_seen     TEXT    NOT NULL,                    -- 最近出现日期
  mention_count INTEGER NOT NULL DEFAULT 1,          -- 被提及次数
  sentiment     TEXT    DEFAULT 'neutral',           -- 总体情感倾向 positive/negative/neutral/mixed
  notes         TEXT    DEFAULT '',                   -- AI 生成的观察笔记
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_pp_user ON person_profiles(user_id);

-- 心理/社交关系分析报告缓存表
CREATE TABLE IF NOT EXISTS insight_reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       BIGINT  NOT NULL,
  scope_type    TEXT    NOT NULL,                    -- 'week' | 'month' | 'quarter' | 'range'
  scope_start   TEXT    NOT NULL,                    -- YYYY-MM-DD
  scope_end     TEXT    NOT NULL,                    -- YYYY-MM-DD
  entry_count   INTEGER NOT NULL DEFAULT 0,
  raw_data      TEXT    NOT NULL,                    -- JSON: AI 提取的结构化分析数据 (海德尔/认知失调/结构平衡)
  telegraph_url TEXT,                                -- Telegraph 发布后的 URL
  tokens        INTEGER DEFAULT 0,                   -- 消耗的 token 数
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, scope_start, scope_end)
);
CREATE INDEX IF NOT EXISTS idx_ir_user ON insight_reports(user_id);
CREATE INDEX IF NOT EXISTS idx_ir_created ON insight_reports(created_at);

-- Telegraph 账号表（按用户缓存 access_token，避免重复 createAccount）
CREATE TABLE IF NOT EXISTS telegraph_accounts (
  user_id       BIGINT PRIMARY KEY,
  access_token  TEXT    NOT NULL,
  author_name   TEXT    DEFAULT '日记姬',
  author_url    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Web 访问令牌表（用户可生成/撤销 token 来控制网页端访问权限）
CREATE TABLE IF NOT EXISTS web_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       BIGINT  NOT NULL,
  token         TEXT    NOT NULL UNIQUE,              -- 随机 token（32 字符 hex）
  label         TEXT    DEFAULT '',                    -- 备注标签
  last_used     TEXT,                                  -- 最后使用时间
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id)                                     -- 每人只保留一个 web token
);
CREATE INDEX IF NOT EXISTS idx_wt_token ON web_tokens(token);

-- Cron 去重锁表（防止定时任务短时间内重复触发）
CREATE TABLE IF NOT EXISTS cron_locks (
  cron_name   TEXT    PRIMARY KEY,                     -- 'morning_greeting' | 'evening_reminder' | 'monthly_backup'
  last_run    TEXT    NOT NULL                         -- 上次执行时间
);

-- ── 长期记忆引擎 v2 (2026-07-21) ──

-- 记忆索引表 — 条目级记忆的元数据、重要性、遗忘曲线参数
CREATE TABLE IF NOT EXISTS memory_index (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id        INTEGER NOT NULL UNIQUE,
  user_id         BIGINT  NOT NULL,
  date            TEXT    NOT NULL,                    -- 日记日期 YYYY-MM-DD
  facts           TEXT    NOT NULL DEFAULT '[]',       -- JSON
  people          TEXT    NOT NULL DEFAULT '[]',       -- JSON
  events          TEXT    NOT NULL DEFAULT '[]',       -- JSON
  topics          TEXT    NOT NULL DEFAULT '[]',       -- JSON
  emotions        TEXT    NOT NULL DEFAULT '[]',       -- JSON
  importance      REAL    NOT NULL DEFAULT 0.3,        -- 重要性 (0-1)
  base_strength   REAL    NOT NULL DEFAULT 30,         -- Ebbinghaus 基础强度 S₀
  current_strength REAL   NOT NULL DEFAULT 30,         -- 当前强度
  recall_count    INTEGER NOT NULL DEFAULT 0,          -- 被检索次数
  last_recalled   TEXT,                                -- 最近检索时间
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mi_user ON memory_index(user_id);
CREATE INDEX IF NOT EXISTS idx_mi_importance ON memory_index(user_id, importance);
CREATE INDEX IF NOT EXISTS idx_mi_date ON memory_index(user_id, date);

-- 记忆链接表 — A-Mem inspired Zettelkasten 风格记忆关联
CREATE TABLE IF NOT EXISTS memory_links (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         BIGINT  NOT NULL,
  source_entry_id INTEGER NOT NULL,
  target_entry_id INTEGER NOT NULL,
  link_type       TEXT    NOT NULL DEFAULT 'weak',     -- 'strong' | 'weak'
  weight          REAL    NOT NULL DEFAULT 0.5,        -- 链接权重 (0-1)
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_entry_id, target_entry_id),
  FOREIGN KEY (source_entry_id) REFERENCES entries(id) ON DELETE CASCADE,
  FOREIGN KEY (target_entry_id) REFERENCES entries(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ml_user ON memory_links(user_id);
CREATE INDEX IF NOT EXISTS idx_ml_source ON memory_links(source_entry_id);
CREATE INDEX IF NOT EXISTS idx_ml_target ON memory_links(target_entry_id);

-- 用户自我画像表
CREATE TABLE IF NOT EXISTS self_profile (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           BIGINT  NOT NULL UNIQUE,
  traits            TEXT    DEFAULT '[]',              -- JSON
  dominant_emotions TEXT    DEFAULT '[]',              -- JSON
  life_themes       TEXT    DEFAULT '[]',              -- JSON
  writing_style     TEXT    DEFAULT '',
  growth_areas      TEXT    DEFAULT '[]',              -- JSON
  summary           TEXT    DEFAULT '',
  total_entries     INTEGER DEFAULT 0,
  total_memories    INTEGER DEFAULT 0,
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sp_user ON self_profile(user_id);

-- Agent 对话历史表（滑动窗口上下文，2026-07-21）
CREATE TABLE IF NOT EXISTS agent_history (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         BIGINT  NOT NULL,
  user_msg        TEXT    NOT NULL,                    -- 用户消息原文
  assistant_msg   TEXT    NOT NULL,                    -- Agent 最终回复
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ah_user ON agent_history(user_id, created_at);

-- Agent 待确认操作表（敏感写操作需用户批准，2026-07-21）
-- ⚠️ action_id 必须是 TEXT，因为存储 crypto.randomUUID() 返回的 UUID 字符串
CREATE TABLE IF NOT EXISTS agent_pending (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         BIGINT  NOT NULL,
  chat_id         BIGINT  NOT NULL,
  action_id       TEXT    NOT NULL UNIQUE,             -- UUID 字符串
  tool_name       TEXT    NOT NULL,
  tool_args       TEXT    NOT NULL,
  description     TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'pending',
  result          TEXT,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ap_user ON agent_pending(user_id, status);

-- 用户偏好表（Agent 人格切换等持久化偏好）
CREATE TABLE IF NOT EXISTS user_preferences (
  user_id     BIGINT  NOT NULL,
  key         TEXT    NOT NULL,
  value       TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, key)
);

-- 回收站表（软删除：删除日记前先用 backupEntryForDelete 备份，2026-08-23）
-- 备份正文/标签/媒体/记忆/记忆索引/记忆链接 的完整 JSON 快照，restore_diary_entry 可整篇恢复
CREATE TABLE IF NOT EXISTS deleted_entries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    BIGINT  NOT NULL,
  entry_id   INTEGER NOT NULL,
  date       TEXT    NOT NULL,
  content    TEXT    NOT NULL,
  mood       TEXT,
  backup     TEXT    NOT NULL,                  -- JSON 快照 {tags, media, memories, memory_index, links}
  deleted_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(entry_id)
);
CREATE INDEX IF NOT EXISTS idx_deleted_user_date ON deleted_entries(user_id, date);

-- 多媒体附件表（图片/视频/语音/音频/文件/动图/贴纸，2026-08-23）
-- 只存 Telegram file_id（同 bot 下永久有效，可随时重新发送），不存文件本体
CREATE TABLE IF NOT EXISTS entry_media (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id       INTEGER NOT NULL,
  user_id        BIGINT  NOT NULL,
  media_type     TEXT    NOT NULL,                -- 'photo'|'video'|'voice'|'audio'|'document'|'video_note'|'animation'|'sticker'
  file_id        TEXT    NOT NULL,                -- Telegram file_id（用于重新发送）
  file_unique_id TEXT,                            -- Telegram file_unique_id（永久唯一标识）
  thumb_file_id  TEXT,                            -- 封面缩略图 file_id（video/video_note/animation 用于视觉识别）
  caption        TEXT,                            -- 用户附带的说明文字（有 caption 时也已写入 entries.content）
  write_seq      INTEGER NOT NULL DEFAULT 0,      -- 对应当天第几次追加（segment 索引）
  ai_desc        TEXT,                            -- 视觉模型生成的内容描述（deepseek-v4-flash-vision-exp）
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_em_entry ON entry_media(entry_id);
CREATE INDEX IF NOT EXISTS idx_em_user ON entry_media(user_id);

-- 与上方表对应的索引在首次创建后会自动生效；
-- 若线上已有旧版数据库，需手动执行本文件中的 entry_media 建表语句

-- ============================================================
-- 兼容已有 D1 数据库的手动迁移提示
-- ============================================================
-- CREATE TABLE IF NOT EXISTS 不会给已存在的表补字段。
-- 如果线上 entry_tags 表是在旧 schema 下创建的，请额外执行：
--   ALTER TABLE entry_tags ADD COLUMN write_seq INTEGER NOT NULL DEFAULT 0;
--
-- 如果线上已有旧版数据库文件，还需要手动创建 entry_insights 表：
-- 执行上方 CREATE TABLE IF NOT EXISTS entry_insights 即可（建议直接重新部署 schema.sql）
