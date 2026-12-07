#!/usr/bin/env node
"use strict";

/**
 * mcp-probe.js —— 外置大脑本地状态探针（STDIO / MCP 最小协议，零依赖）
 *
 * 接入方式（任何支持 MCP 的客户端，如 Claude Desktop / WorkBuddy / Cursor，选 STDIO）：
 *   命令：node
 *   参数：<本脚本绝对路径>
 *   工作目录：外置大脑库根（可选，默认脚本上级目录）
 *
 * 暴露工具：
 *   probe_status   运行本地状态探测，返回当前库文档数（实时统计，非硬编码）
 *   brain_briefing 开口摘要：profile_core 身份项 + 激活否决 + 最近 3 条状态 + 待裁决条数
 *   brain_search   回忆检索：默认 SQLite 关键词检索（FTS5），装了本地向量模块才升级为混合；保留否决提醒与卡片加权，过滤隔离源
 *   brain_status   写一条即时状态：先过隐私防火墙，通过后落 status_log 并刷新镜像
 *   brain_propose  登记待裁决提案：只写 proposals(pending)，不直接改 topics/decisions/vetoes
 *
 * 统计口径（probe_status 结果中同时给出，避免口径争议）：
 *   total_all   库内全部 .md，仅排除 .git / .obsidian / node_modules 元数据目录
 *   curated     正式笔记口径（与 vault-audit.js 的排除目录一致）
 *   indexed     记忆索引清单条数（读 state/index-manifest.json）
 *
 * 进程内约束：除 --once CLI 外，所有日志只写 stderr；stdout 只走 JSON-RPC 帧。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const brain = require("./lib/brain-db");
const core = require("./lib/search-core");
const hybrid = require("./lib/hybrid-search");
const recall = require("./recall");
const guard = require("./lib/privacy-guard");
const recentCandidates = require("./lib/recent-candidates");
const embed = require("./lib/local-embed");

const VAULT =
  process.env.MEMORY_VAULT ||
  path.resolve(__dirname, "..");

// 纯元数据目录：版本控制 / 编辑器插件 / 依赖
const META_DIRS = new Set([".git", ".obsidian", "node_modules", ".trash"]);

// 正式笔记口径：与 .scripts/vault-audit.js 的 FORBIDDEN_DIRS 对齐
const CURATED_FORBIDDEN = new Set([
  ".obsidian", ".git", ".workbuddy", ".scripts", "node_modules",
  ".trash", "_模板", "00-收件箱", "_对话候选", "state", "eval",
  "backups", "_归档",
]);

function walkMd(dir, excludeSet, out) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of ents) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (excludeSet.has(ent.name)) continue;
      walkMd(p, excludeSet, out);
    } else if (ent.isFile() && /\.md$/i.test(ent.name)) {
      out.push(path.relative(VAULT, p).replace(/\\/g, "/"));
    }
  }
  return out;
}

function topBreakdown(relList) {
  const map = new Map();
  for (const rel of relList) {
    const top = rel.includes("/") ? rel.split("/")[0] : "(根目录)";
    map.set(top, (map.get(top) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

function countIndexed() {
  const manifest = path.join(__dirname, "state", "index-manifest.json");
  try {
    const j = JSON.parse(fs.readFileSync(manifest, "utf8"));
    return j.notes ? Object.keys(j.notes).length : null;
  } catch {
    return null;
  }
}

/**
 * 当前到底能不能语义检索。
 * 光看「装没装包」不够：包装了但一条向量都没算，实际还是按词搜，得说实话。
 */
function embedModeInfo() {
  let chunkTotal = 0;
  let vectorTotal = 0;
  let dbReadable = false;

  try {
    const dbPath = brain.getDbPath();
    if (fs.existsSync(dbPath)) {
      const db = brain.openBrainDb(dbPath);
      try {
        const c = db.prepare("SELECT count(*) AS n FROM chunks").get();
        chunkTotal = Number(c && c.n) || 0;
        const v = db.prepare("SELECT count(*) AS n FROM chunk_embeddings").get();
        vectorTotal = Number(v && v.n) || 0;
        dbReadable = true;
      } finally {
        try {
          db.close();
        } catch (err) {
          /* 关不掉不影响结论 */
        }
      }
    }
  } catch (err) {
    logStderr(`embedModeInfo: ${err && err.message ? err.message : String(err)}`);
  }

  const packageReady = embed.isEmbedAvailable();

  if (packageReady && vectorTotal > 0) {
    return {
      mode: "混合检索（关键词+向量）",
      note: "语义相近的说法也能搜到",
      package_installed: true,
      chunk_total: chunkTotal,
      vector_total: vectorTotal,
    };
  }
  if (packageReady && vectorTotal === 0) {
    return {
      mode: "当前为纯关键词检索（FTS5）",
      note: "向量模块装了，但库里一条向量都没有；跑 node .scripts/build-vectors.js 补上才生效",
      package_installed: true,
      chunk_total: chunkTotal,
      vector_total: 0,
    };
  }
  return {
    mode: "当前为纯关键词检索（FTS5）",
    note: "没装可选的向量模块，只按字面匹配，换个说法可能搜不到",
    package_installed: false,
    chunk_total: dbReadable ? chunkTotal : 0,
    vector_total: 0,
  };
}

function probe() {
  const totalAll = walkMd(VAULT, META_DIRS, []);
  const curated = walkMd(VAULT, CURATED_FORBIDDEN, []);
  const indexed = countIndexed();
  const retrieval = embedModeInfo();

  const stats = {
    vault: VAULT,
    scanned_at: new Date().toISOString(),
    doc_count: totalAll.length, // 主数字：全库可见 .md
    scopes: {
      total_all: totalAll.length,
      curated_notes: curated.length,
      indexed_notes: indexed,
    },
    breakdown_top_dir: Object.fromEntries(topBreakdown(totalAll)),
    retrieval,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cwd: process.cwd(),
    },
  };
  return stats;
}

// ---------- 最小 JSON-RPC over STDIO ----------

const SERVER_INFO = { name: "second-brain", version: "1.0.0" };
const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "probe_status",
    description:
      "运行本地状态探测并返回当前库文档数与检索模式（纯关键词 / 混合）。用于回答“当前库有多少篇文档”“搜索是语义的还是按词的”之类问题；返回实时统计结果与各口径分项。",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["total_all", "curated_notes", "indexed_notes"],
          description: "可选：指定返回哪一口径的数字，默认 total_all",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "brain_briefing",
    description:
      "开口先调：返回 profile_core 全部身份项、激活否决项、最近 3 条状态日志与待裁决提案条数；最新状态超过 48 小时会标注「现状未知」。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "brain_search",
    description:
      "回忆/判断/决策前检索：默认本地关键词检索（FTS5），装了可选向量模块才升级为混合检索。保留否决提醒与卡片加权，过滤已隔离来源。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索问题（必填）" },
        top: { type: "number", description: "返回条数，1–30，默认 10" },
        date_from: { type: "string", description: "可选：起始日期 YYYY-MM-DD（含），按事件日期预过滤" },
        date_to: { type: "string", description: "可选：截止日期 YYYY-MM-DD（含），按事件日期预过滤" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "brain_status",
    description:
      "记录一条即时状态：先过隐私防火墙，通过后写 status_log 并刷新 _近期.md；命中红线则写入隔离表且不落状态日志。",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["work", "money", "health", "music", "daily", "other"],
        },
        summary: { type: "string", description: "状态摘要（必填）" },
        event_date: { type: "string", description: "YYYY-MM-DD，默认当天" },
        source_ref: { type: "string", description: "可选：来源引用路径" },
      },
      required: ["category", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "brain_propose",
    description:
      "登记一条待裁决提案：只写 proposals(status=pending)，绝不直接改 topics/decisions/vetoes；先过隐私防火墙与枚举校验。写入成功后自动刷新 待裁决清单.md。",
    inputSchema: {
      type: "object",
      properties: {
        proposal_type: {
          type: "string",
          enum: [
            "topic_update", "new_veto", "new_decision", "privacy_confirm",
            "maint_log_trim", "stale_review", "mistake_fix", "summary_confirm",
            "archive_decision",
          ],
        },
        target_ref: { type: "string", description: "提案指向的主题/路径（必填）" },
        source_tier: {
          type: "string",
          enum: ["user_verbatim", "ai_inference", "system_check"],
        },
        summary_one_line: { type: "string", description: "一句话摘要（必填）" },
        payload_json: { description: "可选：结构化负载，对象或 JSON 字符串" },
        evidence_ref: { type: "string", description: "证据引用（必填）" },
      },
      required: ["proposal_type", "target_ref", "source_tier", "summary_one_line", "evidence_ref"],
      additionalProperties: false,
    },
  },
];

// ---------- 枚举校验（与 brain-db.js 的 CHECK 约束逐字对齐） ----------

const STATUS_CATEGORIES = new Set(["work", "money", "health", "music", "daily", "other"]);
const PROPOSAL_TYPES = new Set([
  "topic_update", "new_veto", "new_decision", "privacy_confirm",
  "maint_log_trim", "stale_review", "mistake_fix", "summary_confirm",
  "archive_decision",
]);
const PROPOSAL_TIERS = new Set(["user_verbatim", "ai_inference", "system_check"]);

// 求职意图：命中后才有资格触发 job 类否决提示（口径与 recall.js 一致）。
const JOB_INTENT_RE = /上班|求职|找工作|岗位|兼职|入职|面试|去哪.*班|干什么活|投简历/;

function logStderr(message) {
  try {
    process.stderr.write(`[brain-mcp] ${message}\n`);
  } catch {
    // stderr 写失败不影响主流程
  }
}

function openDb() {
  const db = brain.openBrainDb(brain.getDbPath());
  try {
    brain.initSchema(db);
  } catch (err) {
    logStderr(`initSchema: ${err && err.message ? err.message : String(err)}`);
  }
  return db;
}

function closeDb(db) {
  if (!db) return;
  try {
    db.close();
  } catch (err) {
    logStderr(`db.close: ${err && err.message ? err.message : String(err)}`);
  }
}

function writeAudit(db, action, target, detail) {
  db.prepare("INSERT INTO audit_log (actor, action, target, detail) VALUES (?, ?, ?, ?)").run(
    "mcp",
    action,
    target == null ? "" : String(target),
    detail == null ? null : String(detail)
  );
}

function sha16(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex").slice(0, 16);
}

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 与 render-mirrors.js 同口径：最新状态距今天凌晨超过 48 小时即视为缺勤。 */
function hoursSince(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const midnight = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return (Date.now() - midnight.getTime()) / 3600000;
}

function okResult(text, structuredContent) {
  return {
    content: [{ type: "text", text: String(text) }],
    structuredContent: structuredContent || {},
  };
}

function errResult(message, structuredContent) {
  return {
    content: [{ type: "text", text: String(message) }],
    structuredContent: { ...(structuredContent || {}), isError: true },
    isError: true,
  };
}

// ---------- 工具实现 ----------

function loadLifePrefsAndTtl(vaultDir, todayStr, rawOverride) {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(todayStr || "")) ? String(todayStr) : todayLocal();
  const res = { prefs: [], active_ttl: [], expired_ttl_count: 0 };
  let raw = rawOverride;
  if (raw == null) {
    const fp = path.join(vaultDir || VAULT, "档案", "生活偏好与临时状态.md");
    if (!fs.existsSync(fp)) return res;
    try {
      raw = fs.readFileSync(fp, "utf8");
    } catch {
      return res;
    }
  }
  const clean = String(raw || "").replace(/<!--[\s\S]*?-->/g, "");
  let section = "";
  for (const line of clean.split(/\r?\n/)) {
    const t = line.trim();
    if (/^##\s+一、/.test(t) || t.includes("长期稳定偏好")) {
      section = "prefs";
      continue;
    }
    if (/^##\s+二、/.test(t) || t.includes("近期临时状态")) {
      section = "ttl";
      continue;
    }
    if (/^##\s+/.test(t)) {
      section = "";
      continue;
    }
    if (!t.startsWith("- ")) continue;
    const body = t.slice(2).trim();
    if (!body) continue;
    if (section === "prefs") {
      if (res.prefs.length < 8) res.prefs.push(body);
    } else if (section === "ttl") {
      const m = body.match(/^\[有效至:\s*(\d{4}-\d{2}-\d{2})\]\s*(.*)$/);
      if (!m) continue;
      const until = m[1];
      const text = (m[2] || "").trim();
      if (!text) continue;
      if (until >= today) res.active_ttl.push({ until, text });
      else res.expired_ttl_count += 1;
    }
  }
  return res;
}

async function handleBriefing() {
  let db = null;
  try {
    db = openDb();
    const profileRows = db.prepare("SELECT key, content FROM profile_core").all();
    const vetoRows = db
      .prepare("SELECT category, item, reason, decided_date FROM vetoes WHERE active = 1 ORDER BY id")
      .all();
    const statusRows = db
      .prepare(
        "SELECT id, event_date, category, summary, source_ref FROM status_log " +
          "ORDER BY event_date DESC, id DESC LIMIT 3"
      )
      .all();
    const pendingRow = db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending'").get();

    const profile = {};
    for (const row of profileRows) profile[String(row.key)] = String(row.content || "");

    const vetoes = vetoRows.map((row) => ({
      category: String(row.category || "other"),
      item: String(row.item || "").trim(),
      reason: String(row.reason || "").trim(),
    }));

    const recentStatus = statusRows.map((row) => ({
      id: Number(row.id),
      event_date: String(row.event_date || ""),
      category: String(row.category || ""),
      summary: String(row.summary || ""),
      source_ref: row.source_ref == null ? null : String(row.source_ref),
    }));

    const latest = recentStatus.length ? recentStatus[0].event_date : "";
    const latestHours = hoursSince(latest);
    const stale = !latest || latestHours === null || latestHours > 48;
    const pendingCount = Number((pendingRow && pendingRow.n) || 0);

    const lines = [];
    if (stale) lines.push("现状未知（最近状态记录超过 48 小时，禁止编造近况）");
    lines.push(
      `身份项 ${Object.keys(profile).length} 个｜激活否决 ${vetoes.length} 条｜最近状态 ${recentStatus.length} 条｜待裁决提案 ${pendingCount} 条`
    );
    if (vetoes.length) lines.push(`硬否决：${vetoes.map((v) => v.item).join("、")}`);
    for (const s of recentStatus) lines.push(`- ${s.event_date}｜${s.category}｜${s.summary}`);

    if (profile.situation_card && String(profile.situation_card).trim()) {
      lines.push("");
      lines.push("【现状卡】");
      lines.push(String(profile.situation_card).trim());
    }

    const lifePrefs = loadLifePrefsAndTtl(VAULT, todayLocal());
    if (lifePrefs.prefs.length || lifePrefs.active_ttl.length) {
      lines.push("");
      lines.push("【生活偏好与当前有效临时状态】");
      for (const p of lifePrefs.prefs) lines.push(`- ${p}`);
      for (const item of lifePrefs.active_ttl) lines.push(`- [有效至 ${item.until}] ${item.text}`);
      if (lifePrefs.expired_ttl_count > 0) {
        lines.push(`（另有 ${lifePrefs.expired_ttl_count} 条过期临时状态已自动屏蔽）`);
      }
    }

    const diaryDigest = recentCandidates.loadRecentDiaryDigest(VAULT, {
      days: 7,
      maxItems: 5,
      maxChars: 650,
    });
    if (diaryDigest.text) {
      lines.push("");
      lines.push("【近7天正式日记（优先核对最新近况，勿用旧卡覆盖）】");
      lines.push(diaryDigest.text);
    }

    const candidateDigest = recentCandidates.loadRecentCandidateDigest(VAULT, { days: 2, maxChars: 420 });
    if (candidateDigest.text) {
      lines.push("");
      lines.push("【近两天聊过（来自 _对话候选，自然接话参考，不视为正式档案）】");
      lines.push(candidateDigest.text);
    }

    const reviewPrompt = recentCandidates.getReviewPromptState(VAULT, pendingCount);
    if (reviewPrompt.due) {
      lines.push("");
      lines.push(
        `【顺路核对提醒】近期攒了 ${reviewPrompt.new_candidates} 条对话候选 / ${reviewPrompt.pending_proposals} 条待审提案。先正常答完当前问题，只在结尾顺口问一句「这周攒了几条新事，要不要花 1 分钟过一遍？」；同意就打开 待裁决清单.md，把条目逐条念给用户听、按用户意见处理，说改天或不理就下次再说，绝不反复催。`
      );
    }

    try {
      const updateStatus = require("./lib/update-status");
      const notice = updateStatus.formatUpdateNotice(updateStatus.readUpdateStatus(VAULT), VAULT);
      if (notice) {
        lines.push("");
        lines.push(notice);
      }
    } catch (err) {
      // 没装这个库 / 缓存坏，都不影响简报
    }

    return okResult(lines.join("\n"), {
      profile,
      vetoes,
      recent_status: recentStatus,
      life_prefs_and_ttl: lifePrefs,
      recent_diaries: diaryDigest.items,
      recent_candidates: candidateDigest.items,
      review_prompt: reviewPrompt,
      stale,
      pending_proposal_count: pendingCount,
    });
  } catch (err) {
    return errResult(`brain_briefing 读取失败：${err && err.message ? err.message : String(err)}`, {});
  } finally {
    closeDb(db);
  }
}

function vetoBlockTerms(items) {
  const terms = [];
  for (const entry of items) {
    const item = String(entry.item || "");
    // 取否决项里长度 >= 2 的片段做检索降权词，不依赖任何具体业务词表
    for (const seg of item.split(/[、,，/｜|（(）)]/)) {
      const word = seg.trim();
      if (word.length >= 2) terms.push(word);
    }
  }
  return [...new Set(terms)];
}

/**
 * 隔离源映射（保守口径）：
 * privacy_quarantine.origin_uid 与 sources.source_uid 等值对齐；
 * sources 表没有 origin_uid 列，chunks 也不带 source_uid，因此只能按
 * sources.original_path 的笔记级路径过滤，无法逐切片回标。
 */
function loadQuarantinePaths(db) {
  const mappingNote =
    "origin_uid ↔ sources.source_uid 等值映射；sources 无 origin_uid 列、chunks 无 source_uid 列，" +
    "仅按 sources.original_path 笔记级路径保守过滤，无法逐切片回标。";
  let blockedUids = [];
  const blockedPaths = new Set();
  try {
    blockedUids = db
      .prepare("SELECT origin_uid FROM privacy_quarantine WHERE status = 'blocked'")
      .all()
      .map((row) => String(row.origin_uid || ""));
    if (blockedUids.length) {
      const placeholders = blockedUids.map(() => "?").join(",");
      const srcRows = db
        .prepare(`SELECT source_uid, original_path FROM sources WHERE source_uid IN (${placeholders})`)
        .all(...blockedUids);
      for (const src of srcRows) {
        const rel = String(src.original_path || "").replace(/\\/g, "/");
        if (rel) blockedPaths.add(rel);
      }
    }
  } catch (err) {
    return { blockedUids: [], blockedPaths: new Set(), filteredCount: 0, mappingNote: `隔离映射读取失败，本次未过滤：${err.message}` };
  }
  return { blockedUids, blockedPaths, filteredCount: 0, mappingNote };
}

function validIsoDate(s) {
  const t = String(s || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
}

function inDateRange(dateStr, from, to) {
  if (!from && !to) return true;
  const d = String(dateStr || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  if (from && d < from) return false;
  if (to && d > to) return false;
  return true;
}

const WANTS_HISTORY_RE = /以前|过去|原本|原来|旧结论|废弃|作废|变化|改过|历史|superseded/i;

function isEntryMirrorRef(rel) {
  return hybrid.ENTRY_MIRROR_REFS.has(path.basename(String(rel || "")));
}

function daysSinceLocal(dateStr) {
  const d = validIsoDate(dateStr);
  if (!d) return null;
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Math.floor((today - target) / 86400000);
}

/** core.rank 非卡片命中的温和新鲜度加成；历史查询与卡片一律不加。 */
function mildRecencyMultiplier(dateStr, isCard, wantsHistory) {
  if (isCard || wantsHistory) return 1.0;
  const diff = daysSinceLocal(dateStr);
  if (diff === null) return 1.0;
  if (diff <= 3) return 1.35;
  if (diff <= 7) return 1.25;
  if (diff <= 14) return 1.10;
  return 1.0;
}

/** 近 days 天顶层日记中，落在日期过滤范围内且日期最新的那篇日期。 */
function latestDiaryDateInRange(vaultDir, days, from, to) {
  const dir = path.join(path.resolve(vaultDir || VAULT), "日记");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return null;
  }
  let latest = null;
  for (const name of names) {
    const m = String(name).match(/^(\d{4}-\d{2}-\d{2})-.+\.md$/i);
    if (!m) continue;
    const date = m[1];
    const diff = daysSinceLocal(date);
    if (diff === null || diff < 0 || diff >= days) continue;
    if (!inDateRange(date, from, to)) continue;
    if (!latest || date > latest) latest = date;
  }
  return latest;
}

function formatEvidencePack(query, results, topScore, dateFrom, dateTo, vetoNotice, latestDiaryDate) {
  const rangeTip = dateFrom || dateTo ? `（日期 ${dateFrom || "*"} ~ ${dateTo || "*"}）` : "";
  // 硬否决提醒必须进纯文本：很多客户端只读 content 里的 text，不看 structuredContent，
  // 只塞进 vetoes 字段等于对它们不存在。
  const vetoLine = vetoNotice ? `硬否决提醒：${vetoNotice}\n\n` : "";
  if (!results.length) {
    // 这句话是给调用方 AI 看的：本库不做同义扩展，0 命中时让它换词重试一次，
    // 比在工具描述里写提示更硬——它就贴在模型下一步要读的位置。
    return (
      vetoLine +
      `库里没有关于「${query}」${rangeTip}的命中记录。` +
      "本库默认关键词检索，不做同义词扩展。请换 2 到 3 个更具体的场景词或同义说法再搜一次（最多重试一次）；" +
      "仍然没有，就告诉用户按这几个词没搜到记录，请用户换个原话里的说法或自己翻一下，不要编造。"
    );
  }

  const buckets = {
    cards: [],
    candidates: [],
    notes: [],
    chats: [],
  };
  for (const r of results) {
    const rel = String(r.rel || "");
    if (
      r.card ||
      rel.startsWith("卡/") ||
      rel.startsWith("档案/人物/") ||
      rel === "档案/生活偏好与临时状态.md" ||
      rel.endsWith("_人物跨账号索引.md")
    ) {
      buckets.cards.push(r);
    } else if (r.from === "recent_candidate" || rel.startsWith("_对话候选/")) {
      buckets.candidates.push(r);
    } else if (rel.startsWith("档案/聊天记录")) {
      buckets.chats.push(r);
    } else {
      buckets.notes.push(r);
    }
  }

  // 本次命中的非卡片条目（对话候选 + 正式日记与笔记）的最新有效日期；
  // 与近 7 天日记最新日期取较新者，用来标出「已被新近况盖过」的旧卡。
  let latestFreshDate = validIsoDate(String(latestDiaryDate || "").slice(0, 10));
  for (const r of [...buckets.candidates, ...buckets.notes]) {
    const d = validIsoDate(String(r.date || "").slice(0, 10));
    if (d && (!latestFreshDate || d > latestFreshDate)) latestFreshDate = d;
  }

  const lines = [`检索「${query}」${rangeTip}命中 ${results.length} 条（最高分 ${topScore}）。`];
  const pushSection = (title, items, isCardSection) => {
    if (!items.length) return;
    lines.push("");
    lines.push(title);
    for (const r of items) {
      const cardDate = validIsoDate(String(r.date || "").slice(0, 10));
      const warn =
        isCardSection &&
        String(r.rel || "").startsWith("卡/") &&
        cardDate &&
        latestFreshDate &&
        cardDate < latestFreshDate
          ? `（⚠️ 复核停在 ${cardDate}，已有 ${latestFreshDate} 新近况，现状以下方新记录为准）`
          : "";
      lines.push(`- [${r.date || "长期"}] ${r.rel} [${r.score}] ${r.snippet || ""}${warn}`);
    }
  };
  pushSection("【核心结论与人物/偏好卡】", buckets.cards, true);
  pushSection("【近30天对话候选】", buckets.candidates, false);
  pushSection("【正式日记与笔记】", buckets.notes, false);
  pushSection("【历史聊天原话】", buckets.chats, false);
  lines.push("");
  lines.push(
    "核对提示：若旧卡与近 7 天日记 / 对话候选冲突，现状以最新日期记录为准，绝不拿旧卡覆盖新近况；标有 superseded 的旧结论不作当前观点；库里没查到的直说没有。"
  );
  return (vetoLine || "") + lines.join("\n");
}

async function handleSearch(args) {
  const query = String((args && args.query) || "").trim();
  if (!query) return errResult("brain_search 缺少 query 参数", {});
  const top = Math.max(1, Math.min(30, Number((args && args.top) || 10)));
  const dateFrom = validIsoDate(args && args.date_from);
  const dateTo = validIsoDate(args && args.date_to);

  // 否决提醒：自己用 loadActiveVetoes() 拼，绝不调用 recall.run()（会污染 stdout）。
  const activeVetoes = recall.loadActiveVetoes();
  const jobVetoes = activeVetoes.filter((v) => v.category === "job" && v.item);
  const vetoTriggered = JOB_INTENT_RE.test(query) && jobVetoes.length > 0;
  const blockTerms = vetoTriggered ? vetoBlockTerms(jobVetoes) : [];
  const vetoNotice = vetoTriggered
    ? `${jobVetoes.map((v) => v.item).join("、")}（已否决：不再作为选项推荐）`
    : null;

  let quarantine = { blocked_uids: [], blocked_paths: [], filtered_count: 0, mapping_note: "" };
  let db = null;
  try {
    db = openDb();
    const q = loadQuarantinePaths(db);
    quarantine = {
      blocked_uids: q.blockedUids,
      blocked_paths: [...q.blockedPaths],
      filtered_count: q.filteredCount,
      mapping_note: q.mappingNote,
    };
  } catch (err) {
    quarantine.mapping_note = `隔离源读取失败：${err.message}`;
  } finally {
    closeDb(db);
  }
  const blockedPaths = new Set(quarantine.blocked_paths);

  const byRel = new Map();
  let forbiddenFiltered = 0;
  const allowMaint =
    Boolean(args && args.include_maint === true) || recentCandidates.MAINT_QUERY_RE.test(query);
  const entryQuery = hybrid.ENTRY_QUERY_RE.test(query);
  const wantsHistory = WANTS_HISTORY_RE.test(query);

  // 词法检索（search-core.rank）
  try {
    const r1 = core.rank(VAULT, query, { top, minScore: 0 });
    for (const r of r1.results) {
      if (recall.isForbiddenRel(r.rel)) {
        forbiddenFiltered++;
        continue;
      }
      if (!allowMaint && String(r.rel || "").includes("_AI维护日志")) continue;
      if (!entryQuery && isEntryMirrorRef(r.rel)) continue;
      const snippet = (r.bestChunk && r.bestChunk.snippet) || r.body || "";
      // 否决词只查 rel 与实际返回片段，不再拿整篇 body 误杀新近况。
      if (blockTerms.some((term) => String(r.rel).includes(term) || String(snippet).includes(term))) {
        continue;
      }
      if (blockedPaths.has(String(r.rel || ""))) {
        quarantine.filtered_count++;
        continue;
      }
      const itemDate = recall.extractDate(r.rel);
      if (!inDateRange(itemDate, dateFrom, dateTo)) continue;
      const relStr = String(r.rel || "");
      const isCardHit =
        Boolean(r.card) ||
        relStr.startsWith("卡/") ||
        relStr.startsWith("档案/人物/") ||
        relStr === "档案/生活偏好与临时状态.md";
      const boosted =
        Number(r.score || 0) * mildRecencyMultiplier(itemDate, isCardHit, wantsHistory);
      byRel.set(r.rel, {
        rel: r.rel,
        name: r.name,
        score: +(Number.isFinite(boosted) ? boosted : 0).toFixed(2),
        matched: (r.matched || []).slice(0, 8),
        date: itemDate,
        section: r.bestChunk ? r.bestChunk.heading : r.name,
        snippet: recall.clip(snippet, 80),
        card: false,
        tier_weight: 1,
        from: "core",
      });
    }
  } catch (err) {
    logStderr(`core.rank: ${err && err.message ? err.message : String(err)}`);
  }

  const lexicalTop = byRel.size ? Math.max(...[...byRel.values()].map((x) => Number(x.score) || 0)) : 0;
  const cardBase = Math.max(lexicalTop, 2);

  // SQLite 混合检索（FTS5 × 本地向量；结论层切片来自 topics 表，tier_weight=2.5 在底层保留）
  let hybridMeta = null;
  try {
    const hybridHits = await hybrid.hybridSearch(query, {
      top: Math.max(top * 4, 40),
      includeMaint: allowMaint,
      vault: VAULT,
      blockTerms,
      dateFrom,
      dateTo,
      recencyBoost: true,
    });
    if (hybridHits && hybridHits.meta) hybridMeta = hybridHits.meta;
    const hybridMax = hybridHits.length ? Math.max(...hybridHits.map((h) => Number(h.score) || 0)) : 0;
    for (const h of hybridHits) {
      if (recall.isForbiddenRel(h.display_ref)) {
        forbiddenFiltered++;
        continue;
      }
      if (!entryQuery && isEntryMirrorRef(h.display_ref)) continue;
      if (
        blockTerms.some(
          (term) => String(h.snippet || "").includes(term) || String(h.display_ref || "").includes(term)
        )
      ) {
        continue;
      }
      if (blockedPaths.has(String(h.display_ref || ""))) {
        quarantine.filtered_count++;
        continue;
      }
      const refStr = String(h.display_ref || "");
      const isCard = Boolean(h.card) || refStr.startsWith("卡/");
      const isPersonOrPref =
        refStr.startsWith("档案/人物/") ||
        refStr === "档案/生活偏好与临时状态.md" ||
        refStr.endsWith("_人物跨账号索引.md");
      const scaleFactor = isCard ? 1.2 : isPersonOrPref ? 1.0 : 0.6;
      const scaled = cardBase * scaleFactor * (hybridMax ? Number(h.score || 0) / hybridMax : 1);
      if (!Number.isFinite(scaled) || scaled <= 0) continue;

      const item = {
        rel: h.display_ref,
        name:
          h.card_meta && h.card_meta.title
            ? h.card_meta.title
            : String(h.display_ref).replace(/\.md$/i, "").split("/").pop(),
        score: +scaled.toFixed(2),
        matched: [],
        date: h.date || recall.extractDate(h.display_ref),
        section: h.section || "切片",
        snippet: h.snippet || "",
        card: isCard,
        tier_weight: Number(h.tier_weight) || 1,
        card_meta: h.card_meta || null,
        from: "hybrid",
      };
      const previous = byRel.get(h.display_ref);
      if (previous) {
        previous.score = +(Number(previous.score || 0) + scaled * 0.35).toFixed(2);
        previous.hybrid_score = +scaled.toFixed(2);
        previous.card = previous.card || isCard;
        continue;
      }
      byRel.set(h.display_ref, item);
    }
  } catch (err) {
    hybridMeta = { available: false, reason: `混合检索异常：${err && err.message ? err.message : String(err)}` };
    logStderr(`hybridSearch: ${hybridMeta.reason}`);
  }

  // 合并近 30 天 _对话候选（只读切片，不入正式库，自然补齐跨窗新鲜上下文）
  try {
    const candHits = recentCandidates.searchRecentCandidates(VAULT, query, { days: 30, maxResults: 3 });
    for (const ch of candHits) {
      if (!inDateRange(ch.date, dateFrom, dateTo)) continue;
      if (blockTerms.some((term) => ch.snippet.includes(term) || ch.rel.includes(term))) continue;
      if (blockedPaths.has(ch.rel)) continue;
      const candScore = +(cardBase * (0.45 + 0.35 * Math.min(1, ch.matchRatio))).toFixed(2);
      const mapKey = `${ch.rel}#${ch.section}`;
      byRel.set(mapKey, {
        rel: ch.rel,
        name: ch.section || ch.date,
        score: candScore,
        matched: ch.matched,
        date: ch.date,
        section: ch.section,
        snippet: `[近30天对话候选] ${ch.snippet}`,
        card: false,
        tier_weight: 1,
        from: "recent_candidate",
      });
    }
  } catch (err) {
    logStderr(`recentCandidates: ${err && err.message ? err.message : String(err)}`);
  }

  const latestDiaryDate = latestDiaryDateInRange(VAULT, 7, dateFrom, dateTo);

  // 合并近 7 天正式日记：实时读顶层日记文件，刚写完未入库也能搜到。
  try {
    const diaryHits = recentCandidates.searchRecentDiaries(VAULT, query, {
      days: 7,
      maxResults: 3,
      blockTerms,
    });
    for (const dh of diaryHits) {
      if (!inDateRange(dh.date, dateFrom, dateTo)) continue;
      if (blockedPaths.has(dh.rel)) continue;
      if (
        blockTerms.some(
          (term) => String(dh.snippet).includes(term) || String(dh.title).includes(term)
        )
      ) {
        continue;
      }
      const diaryScore = +(cardBase * (0.55 + 0.35 * Math.min(1, dh.matchRatio))).toFixed(2);
      const previous = byRel.get(dh.rel);
      if (previous) {
        if (diaryScore > Number(previous.score || 0)) previous.score = diaryScore;
        continue;
      }
      byRel.set(dh.rel, {
        rel: dh.rel,
        name: dh.title || dh.date,
        score: diaryScore,
        matched: dh.matched,
        date: dh.date,
        section: dh.section,
        snippet: `[近7天正式日记] ${dh.snippet}`,
        card: false,
        tier_weight: 1,
        from: "recent_diary",
      });
    }
  } catch (err) {
    logStderr(`recentDiaries: ${err && err.message ? err.message : String(err)}`);
  }

  const results = [...byRel.values()]
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
    .slice(0, top);
  const topScore = results.length ? results[0].score : 0;

  const text = formatEvidencePack(
    query,
    results,
    topScore,
    dateFrom,
    dateTo,
    vetoNotice,
    latestDiaryDate
  );

  return okResult(text, {
    query,
    top,
    date_filter: { from: dateFrom, to: dateTo },
    results,
    count: results.length,
    top_score: topScore,
    forbidden_filtered: forbiddenFiltered,
    vetoes: { triggered: vetoTriggered, notice: vetoNotice, blocked_terms: blockTerms },
    quarantine,
    hybrid: hybridMeta,
  });
}

/** 子进程刷新镜像：stdout 一律不接入 JSON-RPC，只接管 stderr。 */
function refreshMirrors() {
  return new Promise((resolve, reject) => {
    const script = path.join(__dirname, "render-mirrors.js");
    let child;
    try {
      child = spawn(process.execPath, [script], {
        cwd: VAULT,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        env: { ...process.env, MEMORY_VAULT: VAULT },
      });
    } catch (err) {
      reject(new Error(`镜像子进程启动失败：${err && err.message ? err.message : String(err)}`));
      return;
    }
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      reject(new Error(`镜像子进程异常：${err && err.message ? err.message : String(err)}`));
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(`render-mirrors 退出码 ${code}${stderr.trim() ? `：${stderr.trim().slice(0, 200)}` : ""}`)
        );
      }
    });
  });
}

async function handleStatus(args) {
  const category = String((args && args.category) || "").trim();
  const summary = String((args && args.summary) || "").trim();
  let eventDate = String((args && args.event_date) || "").trim();
  const sourceRef = args && args.source_ref != null ? String(args.source_ref) : null;

  if (!summary) return errResult("brain_status 缺少 summary", {});
  if (!STATUS_CATEGORIES.has(category)) {
    return errResult(`category 非法：${category}（允许：${[...STATUS_CATEGORIES].join("/")}）`, { category });
  }
  if (!eventDate) eventDate = todayLocal();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
    return errResult(`event_date 非法：${eventDate}（应为 YYYY-MM-DD）`, { event_date: eventDate });
  }

  const guardCheck = guard.checkPrivacy(summary);
  let db = null;
  let statusId = null;

  try {
    db = openDb();
    if (guardCheck.blocked) {
      const originUid = `mcp_status:${eventDate}:${sha16(summary)}`;
      const q = guard.quarantineIfNeeded(db, originUid, summary);
      writeAudit(db, "brain_status_blocked", originUid, `blocked:${q.categories.join(",")}`);
      return errResult(
        `内容命中隐私红线（${q.categories.join("、")}），已写入隔离表，未写入状态日志。`,
        { blocked: true, categories: q.categories, quarantine_id: q.quarantine_id }
      );
    }

    const result = db
      .prepare("INSERT INTO status_log (event_date, category, summary, source_ref) VALUES (?, ?, ?, ?)")
      .run(eventDate, category, summary, sourceRef);
    statusId = Number(result.lastInsertRowid);
    writeAudit(db, "brain_status", eventDate, `category=${category}; id=${statusId}`);
  } catch (err) {
    return errResult(`brain_status 写入失败：${err && err.message ? err.message : String(err)}`, {});
  } finally {
    closeDb(db);
  }

  // 镜像刷新为尽力而为：状态日志已落库，镜像失败不回滚。
  let mirrorRefreshed = false;
  let mirrorError = null;
  try {
    await refreshMirrors();
    mirrorRefreshed = true;
  } catch (err) {
    mirrorError = String(err && err.message ? err.message : err);
    logStderr(`render-mirrors: ${mirrorError}`);
  }

  return okResult(`状态已记录：${eventDate}｜${category}｜${summary}`, {
    written: true,
    status_id: statusId,
    event_date: eventDate,
    category,
    summary,
    source_ref: sourceRef,
    mirror_refreshed: mirrorRefreshed,
    mirror_error: mirrorError,
  });
}

async function handlePropose(args) {
  const proposalType = String((args && args.proposal_type) || "").trim();
  const targetRef = String((args && args.target_ref) || "").trim();
  const sourceTier = String((args && args.source_tier) || "").trim();
  const summary = String((args && args.summary_one_line) || "").trim();
  const evidenceRef = String((args && args.evidence_ref) || "").trim();
  let payloadJson = args && args.payload_json;

  if (!PROPOSAL_TYPES.has(proposalType)) {
    return errResult(
      `proposal_type 非法：${proposalType}（允许：${[...PROPOSAL_TYPES].join("/")}）`,
      { proposal_type: proposalType }
    );
  }
  if (!PROPOSAL_TIERS.has(sourceTier)) {
    return errResult(
      `source_tier 非法：${sourceTier}（允许：${[...PROPOSAL_TIERS].join("/")}）`,
      { source_tier: sourceTier }
    );
  }
  if (!targetRef) return errResult("brain_propose 缺少 target_ref", {});
  if (!summary) return errResult("brain_propose 缺少 summary_one_line", {});
  if (!evidenceRef) return errResult("brain_propose 缺少 evidence_ref", {});

  if (payloadJson == null) payloadJson = {};
  payloadJson = typeof payloadJson === "object" ? JSON.stringify(payloadJson) : String(payloadJson);

  // payload_json 装的是提案正文，比 summary 更容易夹带敏感内容，必须一起过防火墙
  const guardText = `${targetRef}\n${summary}\n${evidenceRef}\n${payloadJson}`;
  let db = null;
  let proposalId = null;

  try {
    db = openDb();
    const g = guard.checkPrivacy(guardText);
    if (g.blocked) {
      const originUid = `mcp_propose:${sha16(guardText)}`;
      const q = guard.quarantineIfNeeded(db, originUid, guardText);
      writeAudit(db, "brain_propose_blocked", originUid, `blocked:${q.categories.join(",")}`);
      return errResult(
        `提案内容命中隐私红线（${q.categories.join("、")}），已隔离，未写入提案表。`,
        { blocked: true, categories: q.categories, quarantine_id: q.quarantine_id }
      );
    }

    const result = db
      .prepare(
        "INSERT INTO proposals (proposal_type, target_ref, source_tier, summary_one_line, payload_json, evidence_ref, status) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'pending')"
      )
      .run(proposalType, targetRef, sourceTier, summary, payloadJson, evidenceRef);
    proposalId = Number(result.lastInsertRowid);
    writeAudit(db, "brain_propose", targetRef, `type=${proposalType}; id=${proposalId}`);
  } catch (err) {
    return errResult(`brain_propose 写入失败：${err && err.message ? err.message : String(err)}`, {});
  } finally {
    closeDb(db);
  }

  // 镜像刷新为尽力而为：提案已落库，待裁决清单刷新失败不回滚。
  let mirrorRefreshed = false;
  let mirrorError = null;
  try {
    await refreshMirrors();
    mirrorRefreshed = true;
  } catch (err) {
    mirrorError = String(err && err.message ? err.message : err);
    logStderr(`render-mirrors: ${mirrorError}`);
  }

  return okResult(`提案已登记（待裁决）：${proposalType} → ${targetRef}`, {
    proposal_id: proposalId,
    proposal_type: proposalType,
    target_ref: targetRef,
    source_tier: sourceTier,
    status: "pending",
    summary_one_line: summary,
    evidence_ref: evidenceRef,
    mirror_refreshed: mirrorRefreshed,
    mirror_error: mirrorError,
  });
}

const TOOL_HANDLERS = {
  brain_briefing: handleBriefing,
  brain_search: handleSearch,
  brain_status: handleStatus,
  brain_propose: handlePropose,
};

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

function send(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + os.EOL);
  } catch {
    // stdout 写失败不抛未捕获异常，避免连接器侧出现无限报错循环
  }
}

function handleToolCall(name, args) {
  const stats = probe();
  const scope = (args && args.scope) || "total_all";
  const count =
    scope === "curated_notes"
      ? stats.scopes.curated_notes
      : scope === "indexed_notes"
        ? stats.scopes.indexed_notes
        : stats.scopes.total_all;

  const text =
    `本地状态探测完成。\n` +
    `当前库文档数：${count}（口径：${scope}）。\n` +
    `分项：全库可见 ${stats.scopes.total_all} 篇 ｜ 正式笔记 ${stats.scopes.curated_notes} 篇 ｜ 索引清单 ${stats.scopes.indexed_notes ?? "不可读"} 篇。\n` +
    `检索模式：${stats.retrieval.mode}（${stats.retrieval.note}；已入库向量 ${stats.retrieval.vector_total} 条）\n` +
    `库路径：${stats.vault}\n扫描时间：${stats.scanned_at}`;

  return {
    content: [{ type: "text", text }],
    structuredContent: { ...stats, selected_scope: scope, selected_count: count },
  };
}

async function handleMessage(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });

    case "notifications/initialized":
    case "notifications/cancelled":
      return; // 通知类消息无需回复

    case "tools/list":
      return reply(id, { tools: TOOLS });

    case "tools/call": {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      if (name === "probe_status") {
        try {
          return reply(id, handleToolCall(name, args));
        } catch (err) {
          return replyError(id, -32000, `探测失败：${err && err.message ? err.message : String(err)}`);
        }
      }
      const handler = TOOL_HANDLERS[name];
      if (!handler) {
        return replyError(id, -32601, `未知工具：${name}`);
      }
      try {
        const result = await handler(args);
        return reply(id, result);
      } catch (err) {
        return replyError(id, -32000, `工具执行失败：${err && err.message ? err.message : String(err)}`);
      }
    }

    case "ping":
      return reply(id, {});

    default:
      return replyError(id, -32601, `不支持的方法：${method}`);
  }
}

// ---------- 输入解析：兼容换行分隔 JSON 与 Content-Length 帧 ----------

let buffer = "";

function processBuffer() {
  // 先尝试 Content-Length 帧（LSP 风格）
  while (buffer.includes("\r\n\r\n") || buffer.includes("\n\n")) {
    const sep = buffer.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
    const headEnd = buffer.indexOf(sep);
    const head = buffer.slice(0, headEnd);
    const m = /content-length:\s*(\d+)/i.exec(head);
    if (!m) break;
    const len = parseInt(m[1], 10);
    const bodyStart = headEnd + sep.length;
    if (buffer.length < bodyStart + len) break;
    const body = buffer.slice(bodyStart, bodyStart + len);
    buffer = buffer.slice(bodyStart + len);
    dispatch(body);
  }
  // 换行分隔 JSON（MCP STDIO 默认）
  let line;
  while ((line = buffer.indexOf("\n")) !== -1) {
    const raw = buffer.slice(0, line).trim();
    buffer = buffer.slice(line + 1);
    if (raw) dispatch(raw);
  }
}

async function dispatch(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return; // 跳过无法解析的帧，不中断进程
  }
  try {
    await handleMessage(msg);
  } catch (err) {
    replyError(msg.id, -32603, `内部错误：${err && err.message ? err.message : String(err)}`);
  }
}

function startStdio() {
  // 直接命令行调用：node mcp-probe.js --once  → 打印一次探测结果，便于本地验收
  if (process.argv.includes("--once")) {
    console.log(JSON.stringify(probe(), null, 2));
    process.exit(0);
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    processBuffer();
  });
  process.stdin.on("end", () => {
    if (buffer.trim()) dispatch(buffer.trim());
  });
}

if (require.main === module) startStdio();

module.exports = {
  SERVER_INFO,
  PROTOCOL_VERSION,
  TOOLS,
  TOOL_HANDLERS,
  probe,
  loadLifePrefsAndTtl,
  handleToolCall,
  handleBriefing,
  handleSearch,
  handleStatus,
  handlePropose,
  startStdio,
};
