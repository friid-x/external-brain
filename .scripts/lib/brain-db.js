#!/usr/bin/env node
"use strict";

/**
 * brain-db.js —— 外置大脑 SQLite 底座（T1.1）
 *
 * 约束：
 *   - 只用 Node.js 内置模块，零 npm 依赖（better-sqlite3 仅作可选兜底）。
 *   - 兼容 node:sqlite 的 DatabaseSync 与 better-sqlite3 的 Database。
 *   - 库文件默认放 <仓库根>/.brain/brain.sqlite（数据跟着文件夹走），可用 BRAIN_DB_DIR 覆盖。
 */

// 压掉 node:sqlite 的实验特性提示（Node 22/23 每次调用都会打）。
// 必须在 require("node:sqlite") 之前执行，否则拦不住；只过滤 SQLite 相关，其余警告照常放行。
const __emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const text = typeof warning === "string" ? warning : (warning && warning.message) || "";
  if (/SQLite/i.test(text) && /experimental/i.test(text)) return;
  return __emitWarning.call(process, warning, ...rest);
};

const fs = require("fs");
const path = require("path");

const DB_FILENAME = "brain.sqlite";
const DEFAULT_DB_DIRNAME = ".brain";

// .scripts/lib -> .scripts -> 仓库根
const VAULT_ROOT = path.resolve(__dirname, "..", "..");

function getDbDir() {
  const override = process.env.BRAIN_DB_DIR;
  const dir =
    override && override.trim()
      ? path.resolve(override.trim())
      : path.join(VAULT_ROOT, DEFAULT_DB_DIRNAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getDbPath() {
  return path.join(getDbDir(), DB_FILENAME);
}

function loadDatabaseCtor() {
  try {
    // Node.js >= 22.5 引入；22.13 起不再需要 --experimental-sqlite（仍有实验期警告）；23.4+ 同样免参数
    const sqlite = require("node:sqlite");
    if (sqlite && typeof sqlite.DatabaseSync === "function") {
      return { driver: "node:sqlite", ctor: sqlite.DatabaseSync };
    }
  } catch (err) {
    // 该运行时没有 node:sqlite，继续尝试下一驱动
  }

  try {
    const Database = require("better-sqlite3");
    if (typeof Database === "function") {
      return { driver: "better-sqlite3", ctor: Database };
    }
  } catch (err) {
    // 未安装可选依赖
  }

  throw new Error(
    "未找到可用的 SQLite 驱动：请使用带 node:sqlite（DatabaseSync）的 Node.js，或安装可选的 better-sqlite3。"
  );
}

function openBrainDb(dbPath) {
  const target = dbPath ? path.resolve(dbPath) : getDbPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const { ctor } = loadDatabaseCtor();
  const db = new ctor(target);

  // 严格顺序，不得调换
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA synchronous = NORMAL;");

  return db;
}

// 唯一建表 DDL（逐字执行，不得增删改）
const SCHEMA_SQL = `PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_uid TEXT NOT NULL UNIQUE,
  origin_type TEXT NOT NULL CHECK(origin_type IN ('legacy_md','daily_note','email','chat_export','manual')),
  original_path TEXT,
  title TEXT NOT NULL,
  event_date TEXT,
  raw_content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  is_frozen INTEGER NOT NULL DEFAULT 0,
  tier_weight REAL NOT NULL DEFAULT 1.0,
  privacy_status TEXT NOT NULL DEFAULT 'clean' CHECK(privacy_status IN ('clean','masked','quarantined')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS profile_core (
  key TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS status_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_date TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('work','money','health','music','daily','other')),
  summary TEXT NOT NULL,
  source_ref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS vetoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL CHECK(category IN ('job','system','lifestyle','other')),
  item TEXT NOT NULL UNIQUE,
  reason TEXT NOT NULL,
  decided_date TEXT NOT NULL,
  evidence_ref TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS topics (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary_3lines TEXT NOT NULL,
  current_state TEXT NOT NULL,
  conditions_bottomline TEXT NOT NULL,
  unresolved TEXT NOT NULL,
  blockers TEXT NOT NULL,
  related_refs TEXT NOT NULL,
  last_reviewed_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_slug TEXT NOT NULL REFERENCES topics(slug),
  decided_date TEXT NOT NULL,
  decision_text TEXT NOT NULL,
  rationale TEXT NOT NULL,
  options_considered TEXT,
  expected_cost TEXT,
  source_tier TEXT NOT NULL CHECK(source_tier IN ('user_verbatim','user_confirmed')),
  evidence_ref TEXT NOT NULL,
  outcome_review TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','reverted','archived')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_type TEXT NOT NULL CHECK(parent_type IN ('topic','decision','source')),
  parent_id TEXT NOT NULL,
  display_ref TEXT NOT NULL,
  event_date TEXT,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  chunk_text TEXT NOT NULL,
  tokenized_text TEXT NOT NULL,
  tier_weight REAL NOT NULL DEFAULT 1.0,
  content_sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  tokenized_text,
  display_ref UNINDEXED,
  content='chunks',
  content_rowid='id',
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  model_name TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vec_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_type TEXT NOT NULL CHECK(proposal_type IN (
    'topic_update','new_veto','new_decision','privacy_confirm',
    'maint_log_trim','stale_review','mistake_fix','summary_confirm','archive_decision'
  )),
  target_ref TEXT NOT NULL,
  source_tier TEXT NOT NULL CHECK(source_tier IN ('user_verbatim','ai_inference','system_check')),
  summary_one_line TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','deferred')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS mistake_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  logged_date TEXT NOT NULL,
  question TEXT NOT NULL,
  what_went_wrong TEXT NOT NULL,
  missed_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','fixed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS privacy_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_uid TEXT NOT NULL UNIQUE,
  hit_categories TEXT NOT NULL,
  masked_preview TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'blocked' CHECK(status IN ('blocked','released_masked','discarded')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_sources_path ON sources(original_path);
CREATE INDEX IF NOT EXISTS idx_chunks_parent ON chunks(parent_type, parent_id);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status, created_at);
CREATE INDEX IF NOT EXISTS idx_status_date ON status_log(event_date DESC);`;

function tableSql(db, name) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row && row.sql ? String(row.sql) : "";
}

/**
 * 一次性结构迁移：给 decisions.status 加 archived，给 proposals.proposal_type 加 archive_decision。
 * 只改表结构，不动任何既有行；迁移前由调用方自行备份数据库。
 */
function migrateArchiveSchema(db) {
  const decisionsSql = tableSql(db, "decisions");
  const proposalsSql = tableSql(db, "proposals");
  const needDecisions = decisionsSql && !decisionsSql.includes("'archived'");
  const needProposals = proposalsSql && !proposalsSql.includes("'archive_decision'");
  if (!needDecisions && !needProposals) return;

  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec("BEGIN IMMEDIATE;");
  try {
    if (needDecisions) {
      db.exec("DROP TABLE IF EXISTS decisions_new;");
      db.exec(`CREATE TABLE decisions_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_slug TEXT NOT NULL REFERENCES topics(slug),
        decided_date TEXT NOT NULL,
        decision_text TEXT NOT NULL,
        rationale TEXT NOT NULL,
        options_considered TEXT,
        expected_cost TEXT,
        source_tier TEXT NOT NULL CHECK(source_tier IN ('user_verbatim','user_confirmed')),
        evidence_ref TEXT NOT NULL,
        outcome_review TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','reverted','archived')),
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );`);
      db.exec(`INSERT INTO decisions_new
        (id, topic_slug, decided_date, decision_text, rationale, options_considered,
         expected_cost, source_tier, evidence_ref, outcome_review, status, created_at)
        SELECT id, topic_slug, decided_date, decision_text, rationale, options_considered,
         expected_cost, source_tier, evidence_ref, outcome_review, status, created_at
        FROM decisions;`);
      db.exec("DROP TABLE decisions;");
      db.exec("ALTER TABLE decisions_new RENAME TO decisions;");
    }

    if (needProposals) {
      db.exec("DROP TABLE IF EXISTS proposals_new;");
      db.exec(`CREATE TABLE proposals_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proposal_type TEXT NOT NULL CHECK(proposal_type IN (
          'topic_update','new_veto','new_decision','privacy_confirm',
          'maint_log_trim','stale_review','mistake_fix','summary_confirm','archive_decision'
        )),
        target_ref TEXT NOT NULL,
        source_tier TEXT NOT NULL CHECK(source_tier IN ('user_verbatim','ai_inference','system_check')),
        summary_one_line TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        evidence_ref TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','deferred')),
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        resolved_at TEXT
      );`);
      db.exec(`INSERT INTO proposals_new
        (id, proposal_type, target_ref, source_tier, summary_one_line, payload_json,
         evidence_ref, status, created_at, resolved_at)
        SELECT id, proposal_type, target_ref, source_tier, summary_one_line, payload_json,
         evidence_ref, status, created_at, resolved_at
        FROM proposals;`);
      db.exec("DROP TABLE proposals;");
      db.exec("ALTER TABLE proposals_new RENAME TO proposals;");
    }

    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // 事务可能已自动回滚
    }
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

/**
 * 一次性结构迁移：给 vetoes 加 tried 标记（1 = 本人试过且已确认不通）。
 * 只加列、默认 0，既有行与旧行为完全不变。
 */
function migrateVetoTried(db) {
  if (!tableSql(db, "vetoes")) return;
  const cols = db.prepare("PRAGMA table_info(vetoes)").all().map((row) => String(row.name));
  if (cols.includes("tried")) return;
  db.exec("ALTER TABLE vetoes ADD COLUMN tried INTEGER NOT NULL DEFAULT 0;");
}

function initSchema(db) {
  db.exec(SCHEMA_SQL);
  migrateArchiveSchema(db);
  migrateVetoTried(db);
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * 中文切词：Intl.Segmenter('zh-CN', { granularity: 'word' })，
 * 长度 >= 2 的中文词额外追加相邻二字 bigram，空格拼接返回。
 */
function tokenizeZh(text) {
  if (text === null || text === undefined) return "";
  const input = String(text);
  if (!input.trim()) return "";

  const tokens = [];
  const push = (token) => {
    if (token) tokens.push(token);
  };

  const appendCjkBigrams = (word) => {
    const cjkChars = Array.from(word).filter((ch) => CJK_CHAR_RE.test(ch));
    if (cjkChars.length >= 2) {
      for (let i = 0; i + 1 < cjkChars.length; i += 1) {
        push(cjkChars[i] + cjkChars[i + 1]);
      }
    }
  };

  let segmenter = null;
  try {
    segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
  } catch (err) {
    segmenter = null;
  }

  if (segmenter) {
    for (const part of segmenter.segment(input)) {
      const word = part.segment.trim();
      if (!word) continue;
      if (!part.isWordLike && !CJK_CHAR_RE.test(word)) continue;

      push(word);
      if (CJK_CHAR_RE.test(word)) appendCjkBigrams(word);
    }
  } else {
    // 兜底：没有 Intl.Segmenter 时按「连续中文 / 连续字母数字」切
    const parts = input.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[A-Za-z0-9_]+/g) || [];
    for (const part of parts) {
      push(part);
      if (CJK_CHAR_RE.test(part)) appendCjkBigrams(part);
    }
  }

  return tokens.join(" ");
}

module.exports = {
  DB_FILENAME,
  getDbDir,
  getDbPath,
  openBrainDb,
  initSchema,
  migrateVetoTried,
  tokenizeZh,
  SCHEMA_SQL,
};
