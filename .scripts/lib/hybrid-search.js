"use strict";

/**
 * hybrid-search.js —— FTS5(BM25) × 本地向量 RRF 混合检索（T2.2）
 *
 * 两条路径：
 *   A. tokenizeZh(query) → chunks_fts MATCH（BM25）取 Top 30，记 ftsRank；
 *   B. local-embed 查询向量 × chunk_embeddings.vec_blob 点积取 Top 30，记 vecRank。
 *
 * 融合公式（逐字按工单）：
 *   score = ((ftsRank ? 1.0 / (60 + ftsRank) : 0) +
 *            (vecRank ? 1.2 / (60 + vecRank) : 0)) * chunk.tier_weight
 *
 * 排序后按 display_ref 去重（同一张卡 / 同一篇笔记只保留最高分），
 * 附短别名 A1..AN。结论层切片（chunks.parent_type='topic'，由 topics 表切出，不是 卡/ 目录）tier_weight=2.5，AI维护日志 tier_weight=0.2。
 * 向量引擎不可用时路径 B 自动缺席，只剩 FTS5，绝不抛异常。
 */

const fs = require("fs");
const path = require("path");

const { openBrainDb, getDbPath, tokenizeZh } = require("./brain-db");
const { embedText, isEmbedAvailable, DIMS, MODEL_ID } = require("./local-embed");

const REAL_VAULT = path.resolve(__dirname, "..", "..");
const CARD_SLUGS = ["work_money", "music", "health"];

// 常驻镜像入口文件默认不占检索坑位；查询明确问及入口/镜像规则时才放行。
const ENTRY_MIRROR_REFS = new Set(["AGENTS.md", "GEMINI.md", "CLAUDE.md"]);
const ENTRY_QUERY_RE = /AGENTS|GEMINI|CLAUDE|唯一入口|入口文件|镜像规则/i;

/** 只给个人向提问做词面扩展，不改变原查询，只补 FTS 检索词。 */
const EXPANSIONS = [
  { re: /开朗|外向|内向|腼腆|性格|社交/, terms: ["社交", "腼腆", "精力", "性格"] },
  { re: /不开心|难过|低落|郁闷|烦|没劲/, terms: ["没劲", "精力", "情绪", "状态"] },
  { re: /决策|该不该|怎么选|选择|怎么办/, terms: ["决定", "选择", "底线", "条件"] },
  { re: /未来|以后|下一步|规划|方向/, terms: ["未来", "方向", "规划", "求职"] },
];

const STOP_TERMS = new Set([
  "我的", "你的", "他的", "她的", "我们", "你们", "他们", "自己",
  "这个", "那个", "这些", "那些", "什么", "怎么", "怎样", "为什么",
  "哪个", "哪些", "哪里", "多少", "时候", "现在", "目前", "最近",
  "之前", "之后", "以后", "后来", "因为", "所以", "但是", "如果",
  "虽然", "不过", "其实", "可能", "应该", "需要", "已经", "还是",
  "还有", "就是", "不是", "没有", "一个", "两个", "几个", "可以",
  "出来", "起来", "下来", "上去", "下去", "到了", "觉得", "开始",
  "打算", "准备", "地方", "东西", "是不是", "如何", "今天", "昨天",
  "明天", "跟你", "跟我", "到底", "最后", "首先", "然后",
]);

const ALIAS_NOISE = new Set([
  "qq", "备注", "两段导出", "高中寝室群恶搞名", "非医院", "lazy", "王之间带空格",
  "与", "和", "的", "群", "单聊", "群聊",
]);

let aliasCache = { key: "", groups: [] };

function loadPersonAliases(vaultDir) {
  const root = path.resolve(vaultDir || REAL_VAULT);
  const indexFile = path.join(root, "档案", "聊天记录_202611", "_人物跨账号索引.md");
  const personDir = path.join(root, "档案", "人物");

  let key = "";
  try {
    if (fs.existsSync(indexFile)) key += `idx:${fs.statSync(indexFile).mtimeMs};`;
  } catch {}
  let personFiles = [];
  try {
    if (fs.existsSync(personDir)) {
      personFiles = fs.readdirSync(personDir).filter((f) => f.endsWith(".md") && !f.startsWith("_")).sort();
      for (const fn of personFiles) {
        key += `${fn}:${fs.statSync(path.join(personDir, fn)).mtimeMs};`;
      }
    }
  } catch {}

  if (!key) return [];
  if (aliasCache.key === key) return aliasCache.groups;

  const groups = [];
  const pushToken = (set, raw) => {
    const t = String(raw || "").replace(/[「」『』"'`]/g, "").trim();
    if (!t) return;
    const lower = t.toLowerCase();
    if (ALIAS_NOISE.has(lower)) return;
    if (t.length < 2) return;
    set.add(t);
  };

  try {
    if (fs.existsSync(indexFile)) {
      const lines = fs.readFileSync(indexFile, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("|")) continue;
        const cells = trimmed.split("|").map((c) => c.trim()).filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
        if (cells.length < 2) continue;
        const std = cells[0];
        const aliasesRaw = cells[1];
        if (!std || std === "标准称呼" || /^-+$/.test(std)) continue;

        const set = new Set();
        pushToken(set, std);
        for (const part of String(aliasesRaw || "").split(/[、，,；;/（）()]+/)) {
          const p = part.trim();
          if (!p) continue;
          pushToken(set, p);
          for (const sub of p.split(/\s+/)) {
            if (sub && sub !== p) pushToken(set, sub);
          }
        }
        if (set.size >= 2) groups.push([...set]);
      }
    }
  } catch {}

  for (const fn of personFiles) {
    try {
      const txt = fs.readFileSync(path.join(personDir, fn), "utf8").replace(/\r\n/g, "\n");
      const end = txt.indexOf("\n---", 4);
      if (!txt.startsWith("---\n") || end === -1) continue;
      const yaml = txt.slice(4, end);
      const stdM = yaml.match(/^同人标准名:\s*(.+)$/m);
      const aliasM = yaml.match(/^别名:\s*(.+)$/m);
      const set = new Set();
      if (stdM) pushToken(set, stdM[1]);
      if (aliasM) {
        for (const part of aliasM[1].split(/[、，,；;/（）()]+/)) pushToken(set, part);
      }
      if (set.size >= 2) groups.push([...set]);
    } catch {}
  }

  aliasCache = { key, groups };
  return groups;
}

function words(query, vaultDir) {
  const out = [];
  const add = (token) => {
    const t = String(token || "").trim().toLowerCase();
    if (!t || t.length < 2) return;
    if (STOP_TERMS.has(t)) return;
    if (!out.includes(t)) out.push(t);
  };

  let base = "";
  try {
    base = tokenizeZh(query);
  } catch (err) {
    base = String(query || "");
  }
  for (const token of String(base).split(/\s+/)) add(token);

  for (const rule of EXPANSIONS) {
    if (rule.re.test(String(query || ""))) for (const t of rule.terms) add(t);
  }

  const qLower = String(query || "").toLowerCase();
  if (qLower) {
    for (const group of loadPersonAliases(vaultDir)) {
      if (group.some((name) => qLower.includes(name.toLowerCase()))) {
        for (const name of group) add(name);
      }
    }
  }

  return out;
}

function isSameVault(vault) {
  try {
    return path.resolve(vault || REAL_VAULT) === REAL_VAULT;
  } catch (err) {
    return false;
  }
}

function blobToVec(blob) {
  if (!blob) return null;
  const bytes = new Uint8Array(blob);
  if (bytes.byteLength % 4 !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vec = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < vec.length; i += 1) vec[i] = view.getFloat32(i * 4, true);
  return vec;
}

function dot(a, b) {
  if (!a || !b) return -Infinity;
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += a[i] * b[i];
  return sum;
}

function clip(text, n = 140) {
  const flat = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return flat.length <= n ? flat : flat.slice(0, Math.max(0, n - 1)) + "…";
}

function cardMeta(db, cache, slug) {
  if (!slug) return null;
  if (cache.has(slug)) return cache.get(slug);
  let meta = null;
  try {
    const row = db
      .prepare(
        "SELECT slug, title, summary_3lines, current_state, conditions_bottomline, " +
          "unresolved, blockers, related_refs, last_reviewed_at, updated_at FROM topics WHERE slug = ?"
      )
      .get(slug);
    if (row) {
      meta = {
        slug: String(row.slug),
        title: String(row.title || ""),
        summary_3lines: String(row.summary_3lines || ""),
        current_state: String(row.current_state || ""),
        conditions_bottomline: String(row.conditions_bottomline || ""),
        unresolved: String(row.unresolved || ""),
        blockers: String(row.blockers || ""),
        related_refs: String(row.related_refs || ""),
        last_reviewed_at: String(row.last_reviewed_at || ""),
        updated_at: String(row.updated_at || ""),
      };
    }
  } catch (err) {
    meta = null;
  }
  cache.set(slug, meta);
  return meta;
}

const WANTS_HISTORY_RE = /以前|过去|原本|原来|旧结论|废弃|作废|变化|改过|历史|superseded/i;
const SUPERSEDED_EXEMPT_REFS = new Set([
  "_规则.md",
  "_长期记忆维护手册.md",
  "_AI协作原则.md",
]);

/**
 * 过滤切片中的已失效行（status: superseded）与废弃横幅；
 * 保留行内反引号讨论、历史查询与规则白名单。
 */
function filterSupersededChunk(text, displayRef, wantsHistory, queryTerms) {
  if (wantsHistory || SUPERSEDED_EXEMPT_REFS.has(displayRef)) {
    return { drop: false, text, ftsZero: false, vecScale: 1 };
  }
  if (/^>\s*⚠️\s*\*\*本文件已废弃/m.test(text)) {
    return { drop: true, text: "", ftsZero: false, vecScale: 1 };
  }

  const rawLines = String(text || "").split(/\r?\n/);
  const hasHeader = rawLines.length > 0 && /^\[[^\]]+\]\s*$/.test(rawLines[0].trim());
  const headerLine = hasHeader ? rawLines[0] : null;
  const bodyLines = hasHeader ? rawLines.slice(1) : rawLines;

  let removed = 0;
  const keptLines = [];
  for (const line of bodyLines) {
    const withoutInlineCode = line.replace(/`[^`]*`/g, "");
    if (
      /status\s*:\s*superseded/i.test(withoutInlineCode) &&
      !/旧结论原文|行末追加/.test(line)
    ) {
      removed += 1;
      continue;
    }
    keptLines.push(line);
  }

  const activeBody = keptLines.join("\n").trim();
  if (!activeBody) {
    return { drop: true, text: "", ftsZero: false, vecScale: 1 };
  }

  const cleanText = headerLine ? `${headerLine}\n${activeBody}` : activeBody;
  let ftsZero = false;
  let vecScale = 1;
  if (removed > 0 && Array.isArray(queryTerms) && queryTerms.length > 0) {
    const cleanLower = cleanText.toLowerCase();
    const stillMatches = queryTerms.some((t) => cleanLower.includes(t));
    if (!stillMatches) {
      ftsZero = true;
      vecScale = 0.5;
    }
  }
  return { drop: false, text: cleanText, ftsZero, vecScale };
}

function validDateStr(s) {
  const t = String(s || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
}

/** 可选的时间新鲜度系数：卡片、历史查询、无合法日期一律 1.0。 */
function recencyMultiplier(dateStr, isCard, wantsHistory) {
  if (isCard || wantsHistory) return 1.0;
  const date = validDateStr(dateStr);
  if (!date) return 1.0;
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const diff = Math.floor((today - target) / 86400000);
  if (diff <= 3) return 1.65;
  if (diff <= 7) return 1.45;
  if (diff <= 14) return 1.20;
  if (diff <= 30) return 1.05;
  return 1.0;
}

/**
 * @param {string} query
 * @param {object} [opts]
 * @param {number} [opts.top=10] 去重后的返回条数
 * @param {boolean} [opts.includeMaint=false] 是否允许 _AI维护日志 进入结果
 * @param {string} [opts.vault] 调用方库根；非当前库直接返回空，避免测试/多库串味
 * @param {string[]} [opts.blockTerms] 命中这些词面的切片直接剔除（否决项硬过滤）
 * @param {string} [opts.dateFrom] 可选起始日期 YYYY-MM-DD（含）
 * @param {string} [opts.dateTo] 可选截止日期 YYYY-MM-DD（含）
 * @returns {Promise<Array>} 结果数组，额外带 .meta 诊断信息
 */
async function hybridSearch(query, opts = {}) {
  const top = Math.max(1, Number(opts.top) || 10);
  const includeMaint = opts.includeMaint === true;
  const recencyBoost = opts.recencyBoost === true;
  const blockTerms = Array.isArray(opts.blockTerms) ? opts.blockTerms.filter(Boolean) : [];
  const dateFrom = validDateStr(opts.dateFrom);
  const dateTo = validDateStr(opts.dateTo);
  const meta = {
    available: false,
    reason: null,
    fts_hits: 0,
    vector_hits: 0,
    embedded: false,
    card_hits: 0,
    date_from: dateFrom,
    date_to: dateTo,
  };

  const out = [];
  out.meta = meta;

  if (!isSameVault(opts.vault)) {
    meta.reason = "非当前库，跳过 SQLite 混合检索";
    return out;
  }

  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    meta.reason = "brain.sqlite 不存在";
    return out;
  }

  let db = null;
  try {
    db = openBrainDb(dbPath);
  } catch (err) {
    meta.reason = `brain.sqlite 无法打开：${err.message}`;
    return out;
  }

  try {
    const terms = words(query, opts.vault || REAL_VAULT);
    const ftsRankById = new Map();
    const chunkById = new Map();

    const dateClauses = [];
    const dateParams = [];
    if (dateFrom || dateTo) dateClauses.push("c.event_date IS NOT NULL");
    if (dateFrom) {
      dateClauses.push("c.event_date >= ?");
      dateParams.push(dateFrom);
    }
    if (dateTo) {
      dateClauses.push("c.event_date <= ?");
      dateParams.push(dateTo);
    }
    const dateSql = dateClauses.length ? " AND " + dateClauses.join(" AND ") : "";

    if (terms.length) {
      const match = terms.map((t) => `"${String(t).replace(/"/g, '""')}"`).join(" OR ");
      let rows = [];
      try {
        rows = db
          .prepare(
            "SELECT c.id, c.parent_type, c.parent_id, c.display_ref, c.event_date, " +
              "c.chunk_index, c.chunk_text, c.tokenized_text, c.tier_weight, " +
              "bm25(chunks_fts) AS bm " +
              "FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid " +
              `WHERE chunks_fts MATCH ?${dateSql} ORDER BY bm LIMIT 80`
          )
          .all(match, ...dateParams);
      } catch (err) {
        meta.reason = `FTS 查询失败：${err.message}`;
        rows = [];
      }
      meta.fts_hits = rows.length;
      rows.forEach((row, index) => {
        ftsRankById.set(Number(row.id), index + 1);
        chunkById.set(Number(row.id), row);
      });
    }

    const vecRankById = new Map();
    if (isEmbedAvailable()) {
      const queryVec = await embedText(query, true);
      if (queryVec) {
        meta.embedded = true;
        let rows = [];
        try {
          rows = db
            .prepare(
              "SELECT e.chunk_id, e.vec_blob, c.id, c.parent_type, c.parent_id, " +
                "c.display_ref, c.event_date, c.chunk_index, c.chunk_text, " +
                "c.tokenized_text, c.tier_weight " +
                "FROM chunk_embeddings e JOIN chunks c ON c.id = e.chunk_id " +
                `WHERE e.model_name = ? AND e.dims = ?${dateSql}`
            )
            .all(MODEL_ID, DIMS, ...dateParams);
        } catch (err) {
          meta.reason = `向量表读取失败：${err.message}`;
          rows = [];
        }

        const scored = [];
        for (const row of rows) {
          const vec = blobToVec(row.vec_blob);
          if (!vec) continue;
          const score = dot(queryVec, vec);
          if (!Number.isFinite(score)) continue;
          scored.push({ row, score });
        }
        scored.sort((a, b) => b.score - a.score);
        const topVec = scored.slice(0, 80);
        meta.vector_hits = topVec.length;
        topVec.forEach((item, index) => {
          const id = Number(item.row.id);
          vecRankById.set(id, index + 1);
          if (!chunkById.has(id)) chunkById.set(id, item.row);
        });
      }
    }

    const wantsHistory = WANTS_HISTORY_RE.test(String(query || ""));
    const entryQuery = ENTRY_QUERY_RE.test(String(query || ""));
    const metaCache = new Map();
    const fused = [];
    for (const [id, chunk] of chunkById) {
      const displayRef = String(chunk.display_ref || "");
      if (!displayRef) continue;
      if (!includeMaint && displayRef.includes("_AI维护日志")) continue;
      if (!entryQuery && ENTRY_MIRROR_REFS.has(path.basename(displayRef))) continue;

      const text = String(chunk.chunk_text || "");
      if (blockTerms.some((term) => text.includes(term) || displayRef.includes(term))) continue;

      const filtered = filterSupersededChunk(text, displayRef, wantsHistory, terms);
      if (filtered.drop) continue;

      const ftsRank = filtered.ftsZero ? 0 : (ftsRankById.get(id) || 0);
      const vecRank = vecRankById.get(id) || 0;
      const tier = Number(chunk.tier_weight) || 1;
      let score =
        ((ftsRank ? 1.0 / (60 + ftsRank) : 0) +
          (vecRank ? (1.2 * filtered.vecScale) / (60 + vecRank) : 0)) *
        tier;
      if (recencyBoost) {
        score *= recencyMultiplier(
          String(chunk.event_date || ""),
          displayRef.startsWith("卡/"),
          wantsHistory
        );
      }
      if (!score) continue;

      fused.push({
        chunk_id: id,
        rel: displayRef,
        display_ref: displayRef,
        parent_type: String(chunk.parent_type || ""),
        parent_id: String(chunk.parent_id || ""),
        date: String(chunk.event_date || ""),
        section: String(chunk.chunk_index == null ? "" : `#${chunk.chunk_index}`),
        snippet: clip(filtered.text),
        score,
        tier_weight: tier,
        fts_rank: ftsRank || null,
        vec_rank: vecRank || null,
        card: displayRef.startsWith("卡/"),
        person_card: displayRef.startsWith("档案/人物/"),
        pref_card: displayRef === "档案/生活偏好与临时状态.md",
        card_meta: chunk.parent_type === "topic" ? cardMeta(db, metaCache, String(chunk.parent_id || "")) : null,
      });
    }

    const byRef = new Map();
    for (const item of fused) {
      const previous = byRef.get(item.display_ref);
      if (!previous || item.score > previous.score) byRef.set(item.display_ref, item);
    }

    const results = [...byRef.values()].sort(
      (a, b) => b.score - a.score || a.display_ref.localeCompare(b.display_ref)
    );

    meta.available = true;
    meta.card_hits = results.filter((r) => r.card).length;

    results.slice(0, top).forEach((item, index) => {
      item.alias = `A${index + 1}`;
      out.push(item);
    });
    return out;
  } catch (err) {
    meta.reason = `混合检索异常：${err.message}`;
    return out;
  } finally {
    try {
      db.close();
    } catch (err) {
      // 关闭失败不影响结果
    }
  }
}

/**
 * 三张试点卡的「门面切片」（chunk_index = 0），给 recall 做 L1 补位。
 * 只读、无写、失败返回空数组。
 */
function listPilotCardFronts(vault) {
  if (!isSameVault(vault)) return [];
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) return [];

  let db = null;
  try {
    db = openBrainDb(dbPath);
    const rows = db
      .prepare(
        "SELECT t.slug, t.title, t.summary_3lines, t.current_state, t.conditions_bottomline, " +
          "t.unresolved, t.blockers, t.related_refs, t.last_reviewed_at, t.updated_at, " +
          "c.display_ref, c.chunk_text, c.event_date, c.tier_weight " +
          "FROM topics t JOIN chunks c " +
          "ON c.parent_type = 'topic' AND c.parent_id = t.slug AND c.chunk_index = 0 " +
          "WHERE t.slug IN ('work_money','music','health')"
      )
      .all();
    const order = { work_money: 0, music: 1, health: 2 };
    return rows
      .map((row) => ({
        slug: String(row.slug),
        rel: String(row.display_ref),
        date: String(row.event_date || row.last_reviewed_at || row.updated_at || "").slice(0, 10),
        snippet: clip(row.chunk_text, 160),
        tier_weight: Number(row.tier_weight) || 2.5,
        card_meta: {
          slug: String(row.slug),
          title: String(row.title || ""),
          summary_3lines: String(row.summary_3lines || ""),
          current_state: String(row.current_state || ""),
          conditions_bottomline: String(row.conditions_bottomline || ""),
          unresolved: String(row.unresolved || ""),
          blockers: String(row.blockers || ""),
          related_refs: String(row.related_refs || ""),
          last_reviewed_at: String(row.last_reviewed_at || ""),
          updated_at: String(row.updated_at || ""),
        },
      }))
      .sort((a, b) => (order[a.slug] == null ? 9 : order[a.slug]) - (order[b.slug] == null ? 9 : order[b.slug]));
  } catch (err) {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch (err) {
        // 忽略
      }
    }
  }
}

module.exports = {
  REAL_VAULT,
  CARD_SLUGS,
  ENTRY_MIRROR_REFS,
  ENTRY_QUERY_RE,
  recencyMultiplier,
  hybridSearch,
  listPilotCardFronts,
  expandQuery: words,
  loadPersonAliases,
  blobToVec,
  dot,
};
