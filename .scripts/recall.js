#!/usr/bin/env node
"use strict";
/**
 * 动态记忆调用（recall）—— 只读、不写任何文件、不改变原文。
 *
 * 流程：
 *   1. 用代码内置的明确关键词表判主题（音乐/健康/职业/长期项目/近期状态/兴趣与创作等，可多主题）；
 *   2. 按主题限定「优先检索区域 + 关键词加权」，调用 search-core.rank 做字面检索；
 *   3. T2.2 起并行调用 hybridSearch（chunks_fts BM25 × 本地向量 RRF），
 *      结论层切片（topics 表切出，不是 卡/ 目录）tier_weight=2.5，AI维护日志 0.2；两者按分数安全融合；
 *   4. 最高分低于阈值或命中数不足时，用命中笔记的标题/高分词构造更具体查询做二次检索；
 *   5. 输出紧凑上下文（默认 ≤1200 字）；
 *   6. --mode=answer 输出固定四段 ≤400 字，不调模型、只抽取拼装。
 *
 * 硬约束：
 *   - 结果里绝不出现 00-收件箱 / _模板 / .scripts / state / .git / .obsidian / .workbuddy / .trash 路径；
 *   - _近期.md 单独标「近期状态，可能已过期」，不与长期档案混为当前事实；
 *   - 命中 job 类否决项时，先输出【硬否决】，并直接剔除含否决词面的切片；
 *   - 向量推理只在本机缓存上跑，不联网、不写回原文。
 *
 * 用法：
 *   node .scripts/recall.js "我之前说音乐方向怎么定的"
 *   node .scripts/recall.js "体重 复查" --json --min-score=999
 *   node .scripts/recall.js "最近进展" --max-chars=600
 *   node .scripts/recall.js "我该不该接这份工作" --mode=answer
 */
const path = require("path");
const fs = require("fs");
const core = require("./lib/search-core");
const brain = require("./lib/brain-db");
const hybrid = require("./lib/hybrid-search");
const { isEmbedAvailable } = require("./lib/local-embed");
const { MAINT_QUERY_RE } = require("./lib/recent-candidates");

const VAULT = path.resolve(
  (process.argv.find((a) => a.startsWith("--vault=")) || "").slice(8) ||
    process.env.MEMORY_VAULT ||
    process.env.DISTILL_VAULT ||
    path.join(__dirname, "..")
);

const REAL_VAULT = path.resolve(__dirname, "..");
const IS_REAL_VAULT = path.resolve(VAULT) === REAL_VAULT;

/** 求职意图：命中后才有资格触发 job 类否决提示。 */
const JOB_INTENT_RE = /上班|求职|找工作|岗位|兼职|入职|面试|去哪.*班|干什么活|投简历/;

/** 明确的主题关键词表：判主题只靠它，绝不调用模型/网络。导出以便单测。 */
const TOPICS = [
  {
    key: "音乐",
    keywords: ["音乐", "编曲", "和声", "音阶", "练琴", "练习曲", "二五一", "调式", "曲目", "吉他", "钢琴", "贝斯", "即兴", "作曲"],
    dirs: ["项目", "学习笔记", "日记"],
    hints: ["音乐", "编曲", "和声", "音阶"],
  },
  {
    key: "健康",
    keywords: ["健康", "体重", "体检", "复查", "睡眠", "饮食", "血压", "症状", "用药", "医生", "运动", "锻炼", "康复"],
    dirs: ["健康", "日记"],
    hints: ["健康", "体重", "体检", "复查"],
  },
  {
    key: "职业",
    keywords: ["职业", "工作", "项目", "任务", "交付", "同事", "面试", "绩效", "复盘", "排期", "上线", "协作", "离职", "辞职", "收入", "现金流"],
    dirs: ["项目", "日记"],
    hints: ["职业", "工作", "项目", "交付"],
  },
  {
    key: "长期项目",
    keywords: ["长期", "方向", "目标", "规划", "里程碑", "路线", "愿景", "总览"],
    dirs: ["项目", "路径"],
    hints: ["长期", "方向", "目标"],
  },
  {
    key: "近期状态",
    keywords: ["最近", "近期", "目前", "现在", "这周", "今天", "当前", "进展", "状态"],
    dirs: ["日记"],
    hints: ["近期", "最近", "进展", "当前状态"],
  },
  {
    key: "工具与设置",
    keywords: ["工具", "软件", "设置", "配置", "环境", "插件", "设备", "电脑", "手机", "安装", "系统"],
    dirs: ["项目", "日记"],
    hints: ["工具", "配置", "环境"],
  },
  {
    key: "人际与沟通",
    keywords: ["沟通", "关系", "朋友", "家人", "同事", "边界", "情绪", "冲突", "表达"],
    dirs: ["日记", "项目"],
    hints: ["沟通", "关系", "情绪"],
  },
  {
    key: "兴趣与创作",
    keywords: ["兴趣", "爱好", "创作", "写作", "小说", "摄影", "画画", "游戏", "阅读", "电影", "旅行"],
    dirs: ["项目", "学习笔记", "日记"],
    hints: ["兴趣", "创作", "爱好"],
  },
];
const TOPIC_BY_KEY = Object.fromEntries(TOPICS.map((t) => [t.key, t]));
const RECENT_FILE = "_近期.md";

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const STOP_WORDS = new Set([
  "我", "你", "他", "她", "它", "我们", "你们", "他们", "自己",
  "的", "了", "在", "是", "有", "和", "跟", "与", "就", "都", "也", "还", "又",
  "很", "太", "更", "最", "说", "过", "吧", "吗", "呢", "呀", "啊",
  "怎么", "怎样", "怎么样", "什么", "多少", "如何", "哪个", "哪里", "哪些",
  "之前", "之后", "以后", "现在", "目前", "然后", "这样", "那样", "这么", "那么",
  "时候", "地方", "东西", "出来", "起来",
  "上次", "以前", "刚才", "说过", "记得", "那个", "这个",
  "关于", "告诉", "知道", "一下", "一个", "有些", "是不是", "有没有", "能不能"
]);

/**
 * 零依赖中文分词提取：Intl.Segmenter + 技术复合词（英文/文件名/点号）并联保护
 */
function extractSearchTerms(text) {
  if (!text) return [];
  const raw = String(text);
  const terms = new Set();

  // 1. 保护技术复合词（如 write-memory.js、_近期.md、gpt-4o）
  const techTokens = raw.match(/[a-zA-Z0-9_.-]{2,}/g) || [];
  for (const t of techTokens) {
    const clean = t.toLowerCase().replace(/^[._-]+|[._-]+$/g, "");
    if (clean.length >= 2 && !STOP_WORDS.has(clean)) terms.add(clean);
  }

  // 2. 原生中文分词
  const segs = [...segmenter.segment(raw)];
  for (const s of segs) {
    if (s.isWordLike) {
      const w = s.segment.trim().toLowerCase();
      if (w.length >= 2 && !STOP_WORDS.has(w)) terms.add(w);
    }
  }

  return [...terms];
}

/** 结果路径二次防御：即使底层索引被改坏，也不让这些区域进上下文。 */
const FORBIDDEN_PARTS = new Set([
  "00-收件箱", "_对话候选", "_模板", ".scripts", ".git", ".obsidian", ".workbuddy", ".trash",
  "node_modules", "state", "eval", "_归档",
]);
function isForbiddenRel(rel) {
  const s = String(rel || "").replace(/\\/g, "/");
  if (s.split("/").some((p) => FORBIDDEN_PARTS.has(p))) return true;
  if (s.includes("_健康档案") || s.includes("健康档案")) return true;
  return /(^|\/)state\//.test(s) || s.includes(".scripts/state");
}

/** 解析 _否决.md：只认「- 」开头的条目。 */
function parseVetoLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
}

/**
 * 读激活否决项：真库走 brain.sqlite，其他库（含单测临时库）只读库根 _否决.md。
 * 失败一律返回空数组，绝不因为否决表读不到而让 recall 崩掉。
 */
function loadActiveVetoes() {
  if (IS_REAL_VAULT) {
    try {
      const dbPath = brain.getDbPath();
      if (fs.existsSync(dbPath)) {
        const db = brain.openBrainDb(dbPath);
        try {
          const rows = db
            .prepare("SELECT category, item, reason FROM vetoes WHERE active = 1 ORDER BY id")
            .all();
          if (rows.length) {
            return rows.map((row) => ({
              category: String(row.category || "other"),
              item: String(row.item || "").trim(),
              reason: String(row.reason || "").trim(),
            }));
          }
        } finally {
          try {
            db.close();
          } catch (err) {
            // 关闭失败不影响读取结果
          }
        }
      }
    } catch (err) {
      // 落回文件
    }
  }

  try {
    return parseVetoLines(fs.readFileSync(path.join(VAULT, "_否决.md"), "utf8")).map((item) => ({
      category: "job",
      item,
      reason: "",
    }));
  } catch (err) {
    return [];
  }
}

/** 否决项 → 需要从结果里剔掉的词面（取每条前半段的核心词，不参与整句匹配）。 */
function vetoBlockTerms(items) {
  const terms = [];
  for (const entry of items) {
    const item = String(entry.item || "").trim();
    if (!item) continue;
    // 「某个方向，不做、不牵线」这类条目只取分隔符前的核心词面
    const core = item.split(/[，,、；;：:（(]/)[0].trim();
    if (core && core.length <= 16) terms.push(core);
  }
  return [...new Set(terms)];
}

/**
 * 字面兜底：检索说「没有」时，再直接扫一遍正文，看这些词到底在不在库里。
 * 用途只有一个——把「库里确实没有」和「索引没召回」分开。
 * 这两句话对用户的含义完全不同，不能混着说。
 */
/** 二次检索的去伪：命中文件必须真的含原查询里的词，否则算跑题。 */
function fileHasAnyWord(rel, needles) {
  try {
    const raw = fs.readFileSync(path.join(VAULT, rel), "utf8");
    return needles.some((n) => raw.includes(n));
  } catch {
    return false;
  }
}

function literalMentions(query, limit = 5) {
  let needles = extractSearchTerms(query);
  if (!needles.length) {
    needles = String(query || "")
      .split(/\s+/)
      .map((w) => w.trim())
      .filter((w) => w.length >= 2);
  }
  if (!needles.length) return [];

  const candidates = [];
  const walk = (dir) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (FORBIDDEN_PARTS.has(ent.name) || ent.name.startsWith(".")) continue;
        walk(p);
      } else if (ent.name.endsWith(".md")) {
        const rel = path.relative(VAULT, p).replace(/\\/g, "/");
        // 与检索同口径：只认正式目录里的笔记；镜像、README、_规则 等根目录文档不算
        if (!core.isFormalRel(rel) || !rel.includes("/")) continue;
        let raw;
        try {
          raw = fs.readFileSync(p, "utf8");
        } catch {
          continue;
        }
        let matches = 0;
        for (const n of needles) {
          if (raw.includes(n)) matches++;
        }
        if (matches > 0) {
          candidates.push({
            rel: path.relative(VAULT, p).replace(/\\/g, "/"),
            matches,
          });
        }
      }
    }
  };
  walk(VAULT);
  candidates.sort((a, b) => b.matches - a.matches);
  return candidates.slice(0, limit).map((c) => c.rel);
}

function detectTopics(query) {
  const q = String(query || "");
  return TOPICS.filter((t) => t.keywords.some((k) => q.includes(k))).map((t) => t.key);
}

function parseArgv(argv) {
  const opts = {};
  const pos = [];
  for (const a of argv) {
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) opts[a.slice(2, eq)] = a.slice(eq + 1);
      else opts[a.slice(2)] = true;
    } else pos.push(a);
  }
  return { opts, pos };
}
const num = (v, d) => {
  const n = Number(v);
  return v === undefined || v === true || !Number.isFinite(n) ? d : n;
};

function clip(s, n) {
  const str = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return str.length <= n ? str : str.slice(0, Math.max(0, n - 1)) + "…";
}

/** 文件名/路径里的日期 → YYYY-MM-DD；没有则「无日期」。 */
function extractDate(rel) {
  const m = String(rel).match(/(20\d{2})[-_.年]?(\d{1,2})[-_.月]?(\d{1,2})/);
  if (!m) return "无日期";
  return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

function isRecent(rel) {
  const s = String(rel).replace(/\\/g, "/");
  return s === RECENT_FILE || s.endsWith("/" + RECENT_FILE);
}

/** 片段：优先从命中的最佳章节切块（bestChunk）中取命中词最多的一行，截到 80 字，绝不复制整篇。 */
function makeSnippet(r) {
  const src = (r.bestChunk && r.bestChunk.snippet) ? r.bestChunk.snippet : String(r.body || "");
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/status\s*:\s*superseded/i.test(l));
  let best = "";
  let bestHits = -1;
  for (const l of lines.slice(0, 40)) {
    const toks = core.tokenize(l);
    let hits = 0;
    for (const t of r.matched || []) if (toks.has(t)) hits++;
    if (hits > bestHits) {
      bestHits = hits;
      best = l;
    }
  }
  return clip(best.replace(/^#+\s*/, "").replace(/^[-*+]\s*/, ""), 80);
}

function topicForRel(rel, topics) {
  if (isRecent(rel)) return "近期状态";
  // 「近期状态」是时间维度，只用于单独标注 _近期.md；内容分组一律用内容主题。
  const contentTopics = topics.filter((k) => k !== "近期状态");
  const first = String(rel).replace(/\\/g, "/").split("/")[0];
  for (const k of contentTopics) if (TOPIC_BY_KEY[k].dirs.includes(first)) return k;
  return contentTopics[0] || "通用";
}

/** 主题相关的排序加权：优先区域 +2，命中主题关键词 +0.5，近期文件 +1（分组仍单独处理）。 */
function relevanceBoost(r, topics, priorityDirs) {
  let boost = 0;
  const first = String(r.rel).replace(/\\/g, "/").split("/")[0];
  if (priorityDirs.includes(first)) boost += 2;
  const kws = topics.flatMap((k) => TOPIC_BY_KEY[k].keywords);
  if ((r.matched || []).some((t) => kws.includes(t))) boost += 0.5;
  if (isRecent(r.rel)) boost += 1;
  return boost;
}

function normalize(r, topics, priorityDirs, from) {
  return {
    rel: r.rel,
    name: r.name,
    score: +Number(r.score || 0).toFixed(2),
    matched: (r.matched || []).slice(0, 8),
    date: extractDate(r.rel),
    section: r.bestChunk ? r.bestChunk.heading : r.name,
    lines: r.bestChunk ? `L${r.bestChunk.startLine}-L${r.bestChunk.endLine}` : "L1",
    snippet: makeSnippet(r),
    topic: topicForRel(r.rel, topics),
    priority: priorityDirs.includes(String(r.rel).replace(/\\/g, "/").split("/")[0]),
    recent: isRecent(r.rel),
    from,
    via_secondary_search: from === "secondary",
    _boost: relevanceBoost(r, topics, priorityDirs),
  };
}

/** 用第一次命中的标题/高分词 + 主题 hints + 原问题构造更具体的二次查询。 */
function buildSecondaryQuery(primaryResults, topics, originalQuery) {
  const parts = [];
  for (const r of primaryResults.slice(0, 2)) parts.push(r.name);
  const words = [];
  for (const r of primaryResults.slice(0, 3)) {
    for (const t of r.matched || []) if (t.length >= 2 && !words.includes(t)) words.push(t);
  }
  parts.push(...words.slice(0, 6));
  parts.push(...topics.flatMap((k) => TOPIC_BY_KEY[k].hints).slice(0, 3));
  parts.push(originalQuery);
  return [...new Set(parts.filter(Boolean))].join(" ").slice(0, 200);
}

function semanticSnapshot() {
  try {
    const p = require("./lib/semantic").probe();
    return {
      available: p.available,
      provider: p.provider,
      reason: p.reason,
      local_only: p.local_only,
      upload_allowed: p.upload_allowed,
    };
  } catch (e) {
    return { available: false, provider: null, reason: `探测失败：${e.message}`, local_only: true, upload_allowed: false };
  }
}

async function run(opts, pos) {
  const query = pos.join(" ").trim();
  if (!query) throw new Error("缺少问题：node recall.js \"你的问题\" [--json]");
  const maxChars = Math.max(200, num(opts["max-chars"], 1200));
  const minScore = num(opts["min-score"], 2);
  const minHits = num(opts["min-hits"], 2);
  const top = Math.max(1, Math.min(30, num(opts.top, 10)));
  const asJson = opts.json === true;

  const topics = detectTopics(query);
  const priorityDirs = [...new Set(topics.flatMap((k) => TOPIC_BY_KEY[k].dirs))];

  // 否决提示：只在「求职意图 + job 类否决项」时触发；命中即先给红线，再从结果里剔除该词面。
  const activeVetoes = loadActiveVetoes();
  const jobVetoes = activeVetoes.filter((v) => v.category === "job" && v.item);
  const vetoTriggered = JOB_INTENT_RE.test(query) && jobVetoes.length > 0;
  const blockTerms = vetoTriggered ? vetoBlockTerms(jobVetoes) : [];
  const vetoNotice = vetoTriggered
    ? `${jobVetoes.map((v) => v.item).join("、")}（已否决：不投、不牵线、不作为求职选项）`
    : null;
  let vetoSuppressed = 0;

  // 第一次检索：minScore=0 让 core 只按相关性下限放行，阈值判断交给 recall 自己。
  const q1 = query;
  const allowMaint = opts["include-maint"] === true || MAINT_QUERY_RE.test(query);
  const r1 = core.rank(VAULT, q1, { top, minScore: 0 });
  const primaryRels = new Set();
  const byRel = new Map();
  let forbiddenFiltered = 0;
  for (const r of r1.results) {
    if (isForbiddenRel(r.rel)) {
      forbiddenFiltered++;
      continue;
    }
    if (!allowMaint && String(r.rel || "").includes("_AI维护日志")) {
      continue;
    }
    const haystack = `${r.rel} ${(r.body || "")} ${(r.bestChunk && r.bestChunk.snippet) || ""}`;
    if (vetoTriggered && blockTerms.some((term) => haystack.includes(term))) {
      vetoSuppressed++;
      continue;
    }
    primaryRels.add(r.rel);
    byRel.set(r.rel, normalize(r, topics, priorityDirs, "primary"));
  }

  // T2.2：SQLite 混合检索（卡/ 2.5 倍、AI维护日志 0.2 倍；向量不可用则纯 FTS5）
  let hybridHits = [];
  let hybridMeta = { available: false, reason: null, fts_hits: 0, vector_hits: 0, embedded: false };
  if (IS_REAL_VAULT) {
    try {
      hybridHits = await hybrid.hybridSearch(query, {
        top: Math.max(top * 4, 40),
        includeMaint: allowMaint,
        vault: VAULT,
        blockTerms,
      });
      if (hybridHits && hybridHits.meta) hybridMeta = hybridHits.meta;
    } catch (err) {
      hybridMeta = { ...hybridMeta, reason: `混合检索失败：${err.message}` };
    }
  }

  const lexicalTop = r1.results.length ? Math.max(...r1.results.map((r) => r.score)) : 0;
  const cardBase = Math.max(lexicalTop, 2);
  const hybridMax = hybridHits.length ? Math.max(...hybridHits.map((h) => h.score)) : 0;
  let hybridTop = 0;

  for (const h of hybridHits) {
    if (isForbiddenRel(h.display_ref)) {
      forbiddenFiltered++;
      continue;
    }
    const isCard = String(h.display_ref).startsWith("卡/");
    const scaled = cardBase * (isCard ? 1.2 : 0.55) * (hybridMax ? h.score / hybridMax : 1);
    if (!Number.isFinite(scaled) || scaled <= 0) continue;
    hybridTop = Math.max(hybridTop, scaled);

    const previous = byRel.get(h.display_ref);
    if (previous) {
      previous.score = +(Number(previous.score || 0) + scaled * 0.35).toFixed(2);
      previous.hybrid_score = +scaled.toFixed(2);
      previous.alias = previous.alias || h.alias;
      continue;
    }

    if (isCard) {
      byRel.set(h.display_ref, {
        rel: h.display_ref,
        name: h.card_meta && h.card_meta.title
          ? h.card_meta.title
          : String(h.display_ref).replace(/^卡\//, "").replace(/\.md$/i, ""),
        score: +scaled.toFixed(2),
        matched: [],
        date:
          (h.card_meta && (h.card_meta.last_reviewed_at || h.card_meta.updated_at)
            ? String(h.card_meta.last_reviewed_at || h.card_meta.updated_at).slice(0, 10)
            : "") ||
          h.date ||
          "无日期",
        section: "卡片",
        lines: "L1",
        snippet: h.snippet,
        topic: "卡片",
        priority: true,
        recent: false,
        from: "hybrid",
        via_secondary_search: false,
        card: true,
        alias: h.alias || null,
        tier_weight: h.tier_weight,
        card_meta: h.card_meta || null,
        _boost: 0,
      });
    } else {
      byRel.set(h.display_ref, {
        rel: h.display_ref,
        name: String(h.display_ref).replace(/\.md$/i, "").split("/").pop(),
        score: +scaled.toFixed(2),
        matched: [],
        date: h.date || extractDate(h.display_ref),
        section: h.section || "切片",
        lines: "L1",
        snippet: h.snippet,
        topic: topicForRel(h.display_ref, topics),
        priority: priorityDirs.includes(String(h.display_ref).split("/")[0]),
        recent: isRecent(h.display_ref),
        from: "hybrid",
        via_secondary_search: false,
        card: false,
        alias: h.alias || null,
        tier_weight: h.tier_weight,
        card_meta: null,
        _boost: 0,
      });
    }
  }

  // L1 补位：只要有一张试点卡命中，就把同层三张卡补齐。
  // 卡片是结论层，不是原始日记；同一问题跨「工作 / 音乐 / 健康」三个维度时不该只给一张。
  const hasCardHit = [...byRel.values()].some((r) => r.card);
  if (hasCardHit) {
    const cardTop = Math.max(
      ...[...byRel.values()].filter((r) => r.card).map((r) => r.score),
      cardBase * 1.2
    );
    for (const front of hybrid.listPilotCardFronts(VAULT)) {
      if (byRel.has(front.rel)) continue;
      byRel.set(front.rel, {
        rel: front.rel,
        name: front.card_meta && front.card_meta.title ? front.card_meta.title : front.slug,
        score: +(cardTop * 0.92).toFixed(2),
        matched: [],
        date: (front.date || "").slice(0, 10) || "无日期",
        section: "卡片",
        lines: "L1",
        snippet: front.snippet,
        topic: "卡片",
        priority: true,
        recent: false,
        from: "hybrid-card-backfill",
        via_secondary_search: false,
        card: true,
        alias: null,
        tier_weight: front.tier_weight,
        card_meta: front.card_meta,
        _boost: 0,
      });
    }
  }

  const topScore = Math.max(lexicalTop, hybridTop);
  const lexicalHits = r1.results.length;
  const hits = byRel.size;
  // 可信下限：低于它说明库里根本没有相关内容。
  // 这时若照旧展开二次检索，会拿无关笔记的标题拼出新查询，把一堆高分但不相关的笔记凑上来——
  // 比"没找到"更糟，因为看起来像找到了。所以这里直接判死，不进入二次检索。
  const credibleFloor = num(opts["credible-floor"], 1);
  const untrustworthy = topScore < credibleFloor;
  let reason = null;
  if (untrustworthy) {
    reason = null;
  } else if (topScore < minScore) {
    reason = `最高分 ${topScore.toFixed(2)} 低于阈值 ${minScore}`;
  } else if (hits < minHits) {
    reason = `命中 ${hits} 篇少于最少 ${minHits} 篇`;
  }
  const triggered = reason !== null;

  let q2 = null;
  let secondaryHits = 0;
  let secondaryDropped = 0;
  if (triggered) {
    q2 = buildSecondaryQuery(r1.results, topics, query);
    const r2 = core.rank(VAULT, q2, { top, minScore: 0 });
    // 二次检索是用「命中笔记的标题词」拼出来的新查询，很容易一路跑偏到无关文档。
    // 这里加一道去伪：文件里必须真的出现原查询的词，否则不算命中。
    let qNeedles = extractSearchTerms(query);
    if (!qNeedles.length) {
      qNeedles = String(query)
        .split(/\s+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 2);
    }
    for (const r of r2.results) {
      if (primaryRels.has(r.rel)) continue; // 合并去重：primary 优先
      if (isForbiddenRel(r.rel)) {
        forbiddenFiltered++;
        continue;
      }
      if (qNeedles.length && !fileHasAnyWord(r.rel, qNeedles)) {
        secondaryDropped++;
        continue;
      }
      byRel.set(r.rel, normalize(r, topics, priorityDirs, "secondary"));
      secondaryHits++;
    }
  }

  const results = untrustworthy
    ? []
    : [...byRel.values()].sort(
        (a, b) => (b.score + b._boost) - (a.score + a._boost) || b.score - a.score || a.rel.localeCompare(b.rel)
      );
  for (const x of results) delete x._boost;
  // 融合后统一重排短别名，保证 A1..AN 与最终顺序一致
  results.forEach((result, index) => {
    result.alias = `A${index + 1}`;
  });

  const cardHits = results.filter((r) => r.card).length;
  const maintHits = results.filter((r) => String(r.rel || "").includes("_AI维护日志")).length;
  const qTerms = [...core.tokenizeQuery(query)].filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  const resultText = results
    .map((r) => `${r.rel} ${r.snippet || ""} ${r.card_meta ? r.card_meta.summary_3lines : ""}`)
    .join(" ");
  // 盲区只报「问题里的词在结果里完全找不到」的词，不做语义猜测
  const blindSpots = qTerms.filter((t) => !resultText.includes(t)).slice(0, 2);

  const data = {
    query,
    topics: topics.length ? topics : ["通用"],
    max_chars: maxChars,
    primary: {
      query: q1,
      top_score: +topScore.toFixed(2),
      hits: lexicalHits,
      merged_hits: hits,
      threshold: minScore,
      min_hits: minHits,
      credible_floor: credibleFloor,
      untrustworthy,
    },
    secondary: { triggered, reason, query: q2, hits: secondaryHits },
    hybrid: {
      enabled: IS_REAL_VAULT,
      embedded: Boolean(hybridMeta.embedded),
      fts_hits: Number(hybridMeta.fts_hits || 0),
      vector_hits: Number(hybridMeta.vector_hits || 0),
      hits: hybridHits.length,
      cards: cardHits,
      maint_hits: maintHits,
      reason: hybridMeta.reason || null,
    },
    vetoes: {
      triggered: vetoTriggered,
      notice: vetoNotice,
      blocked_terms: blockTerms,
      suppressed: vetoSuppressed,
    },
    blind_spots: blindSpots,
    results,
    forbidden_filtered: forbiddenFiltered,
    recent_separate: true,
    semantic: semanticSnapshot(),
    note: "只读上下文；_近期.md 标为「近期状态，可能已过期」；结果已排除候选区、模板、运行态与隐藏目录等非正式区域；卡/ 为 L1 结论页。",
  };

  if (opts.mode === "answer") {
    data.mode = "answer";
    // 固定四段总预算 400 字，不受 --max-chars 影响，避免四段被截成半段
    const answer = renderAnswer(data, 400);
    data.answer = answer;
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(answer);
    }
    return data;
  }

  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
    return data;
  }
  return renderText(data, maxChars);
}

/** 文本输出：按主题分组，严格字符预算 ≤ maxChars。 */
function renderText(data, maxChars) {
  const out = [];
  let used = 0;
  let alive = true;
  const push = (s) => {
    if (!alive) return false;
    const room = maxChars - used;
    // 每行额外预留 1 个换行符，使最终 stdout.length（join("\n")）也不超预算。
    const cost = s.length + 1;
    if (cost <= room) {
      out.push(s);
      used += cost;
      return true;
    }
    const take = Math.max(0, room - 2);
    out.push(s.slice(0, take) + "…");
    used = maxChars;
    alive = false;
    return false;
  };

  push(`查询：「${data.query}」｜主题：${data.topics.join("、")}`);
  push(
    `第一次检索 ${data.primary.hits} 篇（最高分 ${data.primary.top_score}；阈值 ${data.primary.threshold} / 最少 ${data.primary.min_hits} 篇）` +
      (data.secondary.triggered
        ? `｜二次检索已触发（${data.secondary.reason}），新增 ${data.secondary.hits} 篇并标注来源`
        : "｜二次检索未触发")
  );
  if (data.forbidden_filtered) push(`（已过滤 ${data.forbidden_filtered} 条非正式区域候选）`);
  if (data.vetoes && data.vetoes.triggered) push(`【硬否决】${data.vetoes.notice}`);
  push("");

  const groups = new Map();
  for (const r of data.results) {
    const g = r.recent ? "__RECENT__" : r.topic;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  // 长期主题组在前，近期状态永远单独放最后
  const ordered = [...groups.keys()].filter((g) => g !== "__RECENT__");
  if (groups.has("__RECENT__")) ordered.push("__RECENT__");

  for (const g of ordered) {
    const isRecentGroup = g === "__RECENT__";
    const header = isRecentGroup
      ? "=== 近期状态，可能已过期（不与长期档案混为当前事实）==="
      : g === "卡片"
        ? "=== 卡片（L1 结论页，2.5 倍优先）==="
        : `=== ${g}（长期档案）===`;
    if (!push(header)) break;
    for (const r of groups.get(g)) {
      if (!push(
        `── ${r.rel}  [${r.score} 分] (${r.lines})${r.priority ? " [优先区域]" : ""}${r.card ? " [L1 卡]" : ""}${r.via_secondary_search ? " [二次检索]" : ""}`
      )) break;
      if (!push(
        `   命中词：${r.matched.join("、") || "（无）"}｜日期：${r.date}${r.recent ? "｜近期状态，可能已过期" : ""}`
      )) break;
      if (!push(`   片段：${r.snippet || "（无片段）"}`)) break;
      if (!push("")) break;
    }
    if (!alive) break;
  }
  if (!data.results.length) {
    if (data.primary.untrustworthy) {
      const literal = literalMentions(data.query);
      if (literal.length) {
        push(
          `⚠️ 索引没召回，但库里字面上有 ${literal.length} 篇提到「${data.query}」：\n` +
            literal.map((x) => `  · ${x}`).join("\n") +
            `\n这说明是检索漏了，不是库里没有。请直接读上面这些文件确认，别回答"没有"。`
        );
      } else {
        push(
          `库里没有关于「${data.query}」的档案（最高相关度 ${data.primary.top_score}，低于可信下限 ${data.primary.credible_floor}）。这是确实没有，不是词没找对。`
        );
      }
    } else {
      push("没有命中。可换更具体的说法，或用 --min-score/--min-hits 调整二次检索触发条件。");
    }
  }

  console.log(out.join("\n"));
  return data;
}

function clipChars(text, n) {
  const flat = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length <= n ? chars.join("") : chars.slice(0, Math.max(0, n - 1)).join("") + "…";
}

/**
 * --mode=answer：固定四段、不调模型、只抽取拼装，总长 <= maxChars（默认 400）。
 * 找不到就写「库里无定论」，不补猜。
 */
function renderAnswer(data, maxChars = 400) {
  const results = data.results || [];
  const card = results.find((r) => r.card);
  const top = results[0];

  const clue =
    card && card.card_meta
      ? card.card_meta.summary_3lines.replace(/\n/g, "；")
      : top
        ? top.snippet
        : "库里无定论";

  const evidence =
    results
      .slice(0, 3)
      .map((r) => `${r.date}｜${r.rel}`)
      .join("；") || "无";

  let blind = "";
  if (card && card.card_meta) {
    blind = String(card.card_meta.blockers || "")
      .split("\n")
      .map((line) => line.replace(/^-\s*/, "").trim())
      .filter(Boolean)
      .join("；");
    if (data.blind_spots && data.blind_spots.length) {
      blind += `；另有「${data.blind_spots.join("」「")}」无直接记录`;
    }
  } else if (data.blind_spots && data.blind_spots.length) {
    blind = `库内无「${data.blind_spots.join("」「")}」的直接记录`;
  } else {
    blind = "未见相反记录；原稿是过往自述，可能已过期";
  }

  let confidence = "低";
  if (card) confidence = top && top.score >= 3 ? "高" : "中";
  else if (results.length) confidence = "中";

  const stats =
    `命中 ${results.length} 条（卡片 ${data.hybrid.cards}、词法 ${data.primary.hits}、` +
    `向量 ${data.hybrid.vector_hits}）`;

  const parts = [
    `【结论线索】${clipChars(clue, 90)}`,
    `【依据（日期+路径）】${clipChars(evidence, 120)}`,
    `【反例或盲区】${clipChars(blind, 90)}`,
    `【把握度与命中统计】${confidence}｜${clipChars(stats, 70)}`,
  ];

  let text = parts.join("\n");
  if ([...text].length > maxChars) text = [...text].slice(0, maxChars - 1).join("") + "…";
  return text;
}

async function main() {
  const { opts, pos } = parseArgv(process.argv.slice(2));
  try {
    await run(opts, pos);
  } catch (e) {
    console.error(`[recall] ${e.message}`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = {
  TOPICS,
  TOPIC_BY_KEY,
  detectTopics,
  isForbiddenRel,
  extractDate,
  isRecent,
  loadActiveVetoes,
  renderAnswer,
  run,
  clip,
};
