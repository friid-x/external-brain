#!/usr/bin/env node
"use strict";

/**
 * render-mirrors.js —— 从 brain.sqlite 单向生成根目录三份轻量镜像（T1.3）
 *
 * 用法：node .scripts/render-mirrors.js
 *
 * 输入（只读）：
 *   - profile_core：who_am_i / current_stage / priorities / decision_style / boundaries
 *                   + situation_card（现状卡，可选，置顶渲染，≤160 字）
 *   - vetoes：active = 1 的全部否决项；其中 tried = 1 的另进「试过且不通」一行
 *   - status_log：最近 3 条状态
 *
 * 输出（只写，不回灌）：
 *   - AGENTS.md（同时写完全相同内容到 GEMINI.md）：<= 1500 字且 < 6000 字节
 *   - _否决.md：<= 200 字，列出全部激活否决项
 *   - _近期.md：<= 300 字，最近 3 条状态；最新状态距今 > 48 小时时首行强制「现状未知」
 *   - 待裁决清单.md：列出 proposals 表中 status='pending' 的全部提案；无提案时写「暂无待裁决提案」
 *   - 卡/工作与钱.md、卡/兴趣.md、卡/健康.md（T2.1）：由 topics + decisions 单向生成
 *
 * 任一文件超出上限就整体失败、不落盘，避免生成超限镜像把入口撑爆。
 * 卡片摘要必须严格三行且 <= 100 字，不满足同样整体失败。
 */

const fs = require("fs");
const path = require("path");

const { openBrainDb, getDbPath } = require("./lib/brain-db");

const VAULT = path.resolve(__dirname, "..");
const STALE_HOURS = 48;
const PROPOSAL_FILE = "待裁决清单.md";

const LIMITS = {
  agentsChars: 1500,
  agentsBytes: 6000,
  vetoChars: 200,
  recentChars: 300,
  summaryChars: 100,
  situationChars: 160,
};

const CARD_MAP = {
  work_money: { file: "卡/工作与钱.md", title: "卡 · 工作与钱" },
  interests: { file: "卡/兴趣.md", title: "卡 · 兴趣" },
  health: { file: "卡/健康.md", title: "卡 · 健康" },
};
const CARD_ORDER = ["work_money", "interests", "health"];
const CARD_SLUGS_SQL = CARD_ORDER.map((s) => `'${s}'`).join(",");
const HISTORY_DIR = "卡/_历史";

const REQUIRED_PROFILE_KEYS = [
  "who_am_i",
  "current_stage",
  "priorities",
  "decision_style",
  "boundaries",
];

/** 新库还没填画像时的兜底值：宁可入口写「未填」，也不要让整次生成失败。 */
const PROFILE_FALLBACK = {
  who_am_i: "未填写（在对话里告诉 AI 你是谁，它会写进来）",
  current_stage: "未填写",
  priorities: "未填写",
  decision_style: "依据（带日期）+ 2～3 个选项 + 各选项代价 + 我的倾向",
  boundaries: "想法与事实或边界冲突时，直率反驳并给依据，不迎合。",
  situation_card: "",
};

function countChars(text) {
  return Array.from(String(text)).length;
}

function hoursSince(dateStr) {
  const matched = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!matched) return null;
  const localMidnight = new Date(
    Number(matched[1]),
    Number(matched[2]) - 1,
    Number(matched[3]),
    0,
    0,
    0,
    0
  );
  return (Date.now() - localMidnight.getTime()) / 3600000;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatStamp(date) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/** 现状卡：置顶渲染，每行一条；未写入时留空，不凭空编阶段。 */
function buildSituationLines(text) {
  const body = String(text || "").trim();
  const lines = ["## 现状卡（置顶 · 每月复核）"];
  if (!body) {
    lines.push("- 未填写。告诉 AI 你现在最要紧的一件事，它会写进来。");
    return lines;
  }
  const chars = countChars(body);
  if (chars > LIMITS.situationChars) {
    throw new Error(
      `profile_core.situation_card 超 ${LIMITS.situationChars} 字（${chars} 字），先压缩再生成`
    );
  }
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line) lines.push(line.startsWith("-") ? line : `- ${line}`);
  }
  return lines;
}

/** 短入口：现状卡置顶 + 身份、检索、硬规则、沟通；细则指向 _规则.md。 */
function buildAgents(profile, situationCard, triedFailed) {
  const triedLine =
    Array.isArray(triedFailed) && triedFailed.length
      ? [`- 试过且不通（别再提）：${triedFailed.join("、")}`]
      : [];
  return [
    "# 外置大脑 · 唯一入口（镜像，由 brain.sqlite 生成，勿手改）",
    "> 细则：_规则.md｜否决：_否决.md｜近况：_近期.md",
    "",
    ...buildSituationLines(situationCard),
    "",
    "## 一、我是谁与优先级",
    `- ${profile.who_am_i}`,
    `- 当前阶段：${profile.current_stage}`,
    `- 优先级：${profile.priorities}`,
    "",
    "## 二、开口与检索",
    "- 新对话先说 brain_briefing；打招呼、纯闲聊除外。",
    "- 回忆/判断/决策先静默 brain_search，自然融入，不报篇数分数；没有就直说没有。",
    "",
    "## 三、硬规则",
    "- 否决表命中即不推荐、不展开（_否决.md）。",
    ...triedLine,
    `- 做重要决定按「${profile.decision_style}」展开，平时不套模板。`,
    `- ${profile.boundaries}`,
    "- 偏好与结论只进提案，不直接改长期记忆；等本人拍板。",
    "",
    "## 四、缺勤",
    "- 无近 48 小时状态时按现状卡办事；禁编造今天的睡眠和精力。",
    "",
    "## 五、沟通",
    "- 结论先行，短句大白话，简单题三句说完；不复述问题，禁黑话套话。",
    "- 有漏洞直说并给替代；压力/迷茫先分清事实、情绪、推测，给最低成本下一步。",
    "",
    "## 六、边聊边记",
    "- 新想法、决定、睡眠：追加到 `_对话候选/YYYY-MM-DD.md`，同天同题合并，不覆盖旧内容。",
    "- 长期结论走 brain_propose，进待裁决，不直接入库。",
    "- 用户明确说「第 N 条同意」时：直接把结论写进 `_规则.md` 或对应笔记，并告诉他写到了哪个文件。",
    "- 提案在数据库里的状态**不会**因为这句话自动更新，下次刷新清单它还在——如实告诉用户，别说「已经处理好了」。",
    "",
    "",
  ].join("\n");
}

function buildVetoes(items) {
  const body = items.length ? items.map((item) => `- ${item}`) : ["- 暂无"];
  return ["# 已否决 · 硬约束（AI 只读）", ...body, ""].join("\n");
}

function buildRecent(rows, stale, stamp) {
  const headerLines = [];
  if (stale) headerLines.push("当前状态：现状未知（超过 48 小时未更新，禁止编造）");
  headerLines.push("# 近期状态（镜像·只读，由 brain.sqlite 单向生成）");
  headerLines.push(`> 最后更新：${stamp} ｜ 最新状态：${rows.length ? rows[0].event_date : "无记录"}`);

  const entries = rows.map((row) => `- ${row.event_date}｜${row.category}｜${row.summary}`);
  const full = [...headerLines, ...entries, ""].join("\n");
  if (countChars(full) <= LIMITS.recentChars) {
    return full;
  }

  const kept = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const candidate = [...headerLines, ...kept, entry, ""].join("\n");
    if (countChars(candidate) <= LIMITS.recentChars) {
      kept.push(entry);
      continue;
    }
    const baseWithoutEntry = [...headerLines, ...kept, ""].join("\n");
    const avail = LIMITS.recentChars - (countChars(baseWithoutEntry) + 1);
    if ((i === 0 && avail > 10) || (i > 0 && avail >= 24)) {
      const truncated = Array.from(entry).slice(0, avail - 1).join("") + "…";
      kept.push(truncated);
    }
    break;
  }

  return [...headerLines, ...kept, ""].join("\n");
}

/** 待裁决清单：只列 status='pending' 的提案，按登记时间正序，供每周过一遍。 */
function buildProposals(rows, stamp) {
  const header = [
    "# 待裁决清单（镜像·只读，由 brain.sqlite 单向生成）",
    `> 最后更新：${stamp} ｜ 待裁决 ${rows.length} 条`,
    "> 同意就照做，不同意就删条目；改完由 AI 更新提案状态，下次生成会重新排列。",
    "",
  ];
  if (!rows.length) return [...header, "- 暂无待裁决提案", ""].join("\n");

  const lines = [...header];
  rows.forEach((row, index) => {
    const type = String(row.proposal_type || "").trim();
    const target = String(row.target_ref || "").trim();
    const summary = String(row.summary_one_line || "").trim();
    const tier = String(row.source_tier || "").trim();
    const evidence = String(row.evidence_ref || "").trim();
    const created = String(row.created_at || "").slice(0, 16);
    lines.push(`${index + 1}. **${summary || "（无摘要）"}**`);
    lines.push(`   - 类型：${type} ｜ 指向：${target}`);
    if (tier) lines.push(`   - 来源：${tier}`);
    if (evidence) lines.push(`   - 依据：${evidence}`);
    if (created) lines.push(`   - 登记：${created}`);
    lines.push("");
  });
  return lines.join("\n");
}

function assertCardSummary(slug, text) {
  const lines = String(text || "").split("\n");
  const chars = countChars(text || "");
  if (lines.length !== 3) {
    throw new Error(`${CARD_MAP[slug].file} 摘要不是三行（${lines.length} 行）`);
  }
  if (chars > LIMITS.summaryChars) {
    throw new Error(`${CARD_MAP[slug].file} 摘要超 ${LIMITS.summaryChars} 字（${chars} 字）`);
  }
}

/** 单张卡：摘要三行 + 现状 + 条件与底线 + 关键决定 + 未解决 + 卡点 + 相关。 */
function buildCardMarkdown(topic, decisions) {
  const slug = String(topic.slug);
  const mapping = CARD_MAP[slug];
  if (!mapping) throw new Error(`未知卡 slug：${slug}`);

  const summary = String(topic.summary_3lines || "");
  assertCardSummary(slug, summary);

  const lines = [];
  lines.push(`# ${mapping.title}`);
  lines.push("");
  lines.push("> **摘要（三行，≤100 字）**");
  for (const line of summary.split("\n")) lines.push(`> ${line.trim()}`);
  lines.push(
    `> 来源：brain.sqlite 单向生成，勿手改｜最后复核：${String(
      topic.last_reviewed_at || ""
    ).slice(0, 10) || "无日期"}`
  );
  lines.push("");
  lines.push("## 现状");
  lines.push("");
  lines.push(String(topic.current_state || "待补充"));
  lines.push("");
  lines.push("## 条件与底线");
  lines.push("");
  lines.push(String(topic.conditions_bottomline || "待补充"));
  lines.push("");
  lines.push("## 关键决定");
  lines.push("");

  const sorted = (decisions || []).slice().sort((a, b) => {
    const byDate = String(a.decided_date || "").localeCompare(String(b.decided_date || ""));
    return byDate || Number(a.id || 0) - Number(b.id || 0);
  });

  if (!sorted.length) {
    lines.push("- 待补充");
  } else {
    for (const decision of sorted) {
      const date = String(decision.decided_date || "");
      lines.push(
        `- **${date}** ${String(decision.decision_text || "待补充")}｜[${date}｜${String(
          decision.evidence_ref || "待补充"
        )}]`
      );
      lines.push(`  - 理由：${String(decision.rationale || "待补充")}`);
      lines.push(`  - 代价：${String(decision.expected_cost || "待补充")}`);
      if (decision.options_considered) lines.push(`  - 备选：${String(decision.options_considered)}`);
    }
  }

  lines.push("");
  lines.push("## 未解决");
  lines.push("");
  lines.push(String(topic.unresolved || "待补充"));
  lines.push("");
  lines.push("## 卡点");
  lines.push("");
  lines.push(String(topic.blockers || "待补充"));
  lines.push("");
  lines.push("## 相关");
  lines.push("");
  lines.push(String(topic.related_refs || "待补充"));
  lines.push("");
  return lines.join("\n");
}

/** 只渲染已播种的卡；三张全缺时返回空（不阻断第 1 天的镜像生成）。 */
function buildCards(topicRows, decisionRows) {
  const topicsBySlug = new Map((topicRows || []).map((row) => [String(row.slug), row]));
  const decisionsBySlug = new Map();
  for (const row of decisionRows || []) {
    const slug = String(row.topic_slug);
    if (!decisionsBySlug.has(slug)) decisionsBySlug.set(slug, []);
    decisionsBySlug.get(slug).push(row);
  }

  const cards = [];
  for (const slug of CARD_ORDER) {
    const topic = topicsBySlug.get(slug);
    if (!topic) continue;
    cards.push({
      slug,
      file: CARD_MAP[slug].file,
      content: buildCardMarkdown(topic, decisionsBySlug.get(slug) || []),
    });
  }
  return cards;
}

/** 历史归档卡：只渲染 status='archived' 的决定，原文、日期、理由、代价、备选、链接全部保留。 */
function buildHistoryMarkdown(topic, decisions) {
  const slug = String(topic.slug);
  const mapping = CARD_MAP[slug];
  if (!mapping) throw new Error(`未知卡 slug：${slug}`);

  const sorted = (decisions || []).slice().sort((a, b) => {
    const byDate = String(a.decided_date || "").localeCompare(String(b.decided_date || ""));
    return byDate || Number(a.id || 0) - Number(b.id || 0);
  });

  const lines = [];
  lines.push(`# ${mapping.title} · 历史归档`);
  lines.push("");
  lines.push("> 来源：brain.sqlite 单向生成，勿手改｜状态：archived");
  lines.push("> 这里只放已归档的旧决定，不参与主卡渲染；旧记录原样保留。");
  lines.push("");
  lines.push("## 已归档决定");
  lines.push("");
  if (!sorted.length) {
    lines.push("- 暂无归档决定");
  } else {
    for (const decision of sorted) {
      const date = String(decision.decided_date || "");
      lines.push(
        `- **${date}** ${String(decision.decision_text || "待补充")}｜[${date}｜${String(
          decision.evidence_ref || "待补充"
        )}]`
      );
      lines.push(`  - 理由：${String(decision.rationale || "待补充")}`);
      lines.push(`  - 代价：${String(decision.expected_cost || "待补充")}`);
      if (decision.options_considered) lines.push(`  - 备选：${String(decision.options_considered)}`);
      if (decision.outcome_review) lines.push(`  - 复盘：${String(decision.outcome_review)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function buildHistoryCards(topicRows, archivedDecisionRows) {
  const topicsBySlug = new Map((topicRows || []).map((row) => [String(row.slug), row]));
  const decisionsBySlug = new Map();
  for (const row of archivedDecisionRows || []) {
    const slug = String(row.topic_slug);
    if (!decisionsBySlug.has(slug)) decisionsBySlug.set(slug, []);
    decisionsBySlug.get(slug).push(row);
  }

  const cards = [];
  for (const slug of CARD_ORDER) {
    const topic = topicsBySlug.get(slug);
    if (!topic) continue;
    const decisions = decisionsBySlug.get(slug) || [];
    if (!decisions.length) continue;
    cards.push({
      slug,
      file: `${HISTORY_DIR}/${path.basename(CARD_MAP[slug].file)}`,
      content: buildHistoryMarkdown(topic, decisions),
    });
  }
  return cards;
}

function assertSize(name, content, maxChars, maxBytes) {
  const chars = countChars(content);
  const bytes = Buffer.byteLength(content, "utf8");
  if (chars > maxChars) {
    throw new Error(`${name} 超限：${chars} 字 > 上限 ${maxChars} 字`);
  }
  if (maxBytes && bytes >= maxBytes) {
    throw new Error(`${name} 超限：${bytes} 字节 >= 上限 ${maxBytes} 字节`);
  }
  return { chars, bytes };
}

function renderMirrors() {
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    throw new Error(`brain.sqlite 不存在：${dbPath}（请先运行 node setup.js）`);
  }

  const db = openBrainDb(dbPath);
  let profileRows;
  let vetoRows;
  let statusRows;
  let triedFailedRows = [];
  let topicRows = [];
  let decisionRows = [];
  let archivedDecisionRows = [];
  let proposalRows = [];

  try {
    profileRows = db.prepare("SELECT key, content FROM profile_core").all();
    vetoRows = db.prepare("SELECT item FROM vetoes WHERE active = 1 ORDER BY id").all();
    // tried 列由 migrateVetoTried 补；老库尚未迁移时按「无试过项」处理，不阻断生成
    try {
      triedFailedRows = db
        .prepare("SELECT item FROM vetoes WHERE active = 1 AND tried = 1 ORDER BY id")
        .all();
    } catch (err) {
      triedFailedRows = [];
    }
    statusRows = db
      .prepare(
        "SELECT event_date, category, summary FROM status_log " +
          "ORDER BY event_date DESC, id DESC LIMIT 3"
      )
      .all();

    // 待裁决提案：表缺失或老库未迁移时按「暂无」处理，不阻断生成
    try {
      proposalRows = db
        .prepare(
          "SELECT id, proposal_type, target_ref, source_tier, summary_one_line, " +
            "evidence_ref, created_at FROM proposals WHERE status = 'pending' " +
            "ORDER BY created_at, id"
        )
        .all();
    } catch (err) {
      proposalRows = [];
    }

    // T2.1：卡片层可能尚未播种（第 1 天数据库里没有 topics 表内容），缺失时跳过而不是失败
    try {
      topicRows = db
        .prepare(
          "SELECT slug, title, summary_3lines, current_state, conditions_bottomline, " +
            "unresolved, blockers, related_refs, last_reviewed_at FROM topics " +
            "WHERE slug IN ('work_money','interests','health')"
        )
        .all();
      decisionRows = db
        .prepare(
          "SELECT id, topic_slug, decided_date, decision_text, rationale, options_considered, " +
            "expected_cost, evidence_ref FROM decisions " +
            "WHERE topic_slug IN ('work_money','interests','health') AND status = 'active' ORDER BY id"
        )
        .all();
      archivedDecisionRows = db
        .prepare(
          "SELECT id, topic_slug, decided_date, decision_text, rationale, options_considered, " +
            "expected_cost, evidence_ref, outcome_review FROM decisions " +
            "WHERE topic_slug IN ('work_money','interests','health') AND status = 'archived' ORDER BY id"
        )
        .all();
    } catch (err) {
      topicRows = [];
      decisionRows = [];
      archivedDecisionRows = [];
    }
  } finally {
    try {
      db.close();
    } catch (err) {
      // 关闭失败不影响读取结果
    }
  }

  const profile = {};
  for (const row of profileRows) profile[String(row.key)] = String(row.content || "").trim();

  const missing = REQUIRED_PROFILE_KEYS.filter((key) => !profile[key]);
  for (const key of missing) profile[key] = PROFILE_FALLBACK[key];

  const vetoItems = vetoRows.map((row) => String(row.item || "").trim()).filter(Boolean);

  const statuses = statusRows.map((row) => ({
    event_date: String(row.event_date || ""),
    category: String(row.category || ""),
    summary: String(row.summary || ""),
  }));

  const latestHours = statuses.length ? hoursSince(statuses[0].event_date) : null;
  const stale = latestHours === null || latestHours > STALE_HOURS;

  const triedFailed = triedFailedRows
    .map((row) => String(row.item || "").trim())
    .filter(Boolean);
  const agents = buildAgents(profile, profile.situation_card, triedFailed);
  const veto = buildVetoes(vetoItems);
  const recent = buildRecent(statuses, stale, formatStamp(new Date()));
  const proposals = buildProposals(proposalRows, formatStamp(new Date()));
  const cards = buildCards(topicRows, decisionRows);
  const historyCards = buildHistoryCards(topicRows, archivedDecisionRows);

  const agentsSize = assertSize("AGENTS.md", agents, LIMITS.agentsChars, LIMITS.agentsBytes);
  assertSize("_否决.md", veto, LIMITS.vetoChars, null);
  assertSize("_近期.md", recent, LIMITS.recentChars, null);

  fs.writeFileSync(path.join(VAULT, "AGENTS.md"), agents, "utf8");
  fs.writeFileSync(path.join(VAULT, "GEMINI.md"), agents, "utf8");
  fs.writeFileSync(path.join(VAULT, "_否决.md"), veto, "utf8");
  fs.writeFileSync(path.join(VAULT, "_近期.md"), recent, "utf8");
  fs.writeFileSync(path.join(VAULT, PROPOSAL_FILE), proposals, "utf8");

  const cardDir = path.join(VAULT, "卡");
  fs.mkdirSync(cardDir, { recursive: true });
  for (const card of cards) {
    fs.writeFileSync(path.join(VAULT, card.file), card.content, "utf8");
  }
  if (historyCards.length) {
    fs.mkdirSync(path.join(VAULT, HISTORY_DIR), { recursive: true });
    for (const card of historyCards) {
      fs.writeFileSync(path.join(VAULT, card.file), card.content, "utf8");
    }
  }

  console.log(
    `[render-mirrors] AGENTS.md/GEMINI.md ${agentsSize.chars} 字 / ${agentsSize.bytes} 字节` +
      `（现状卡 ${countChars(profile.situation_card || "")} 字，试过不通 ${triedFailed.length} 条）；` +
      `_否决.md ${countChars(veto)} 字（${vetoItems.length} 条）；` +
      `_近期.md ${countChars(recent)} 字（${statuses.length} 条，${stale ? "现状未知" : "48 小时内"}）；` +
      `${PROPOSAL_FILE} ${proposalRows.length} 条待裁决；` +
      `卡/ ${cards.length} 张（${cards.map((c) => c.slug).join("、") || "未播种"}）；` +
      `历史归档 ${historyCards.length} 张`
  );

  return { agents, veto, recent, stale, statuses, cards, historyCards, proposals };
}

module.exports = {
  LIMITS,
  CARD_MAP,
  CARD_ORDER,
  REQUIRED_PROFILE_KEYS,
  countChars,
  hoursSince,
  buildAgents,
  buildSituationLines,
  buildVetoes,
  buildRecent,
  buildProposals,
  assertCardSummary,
  buildCardMarkdown,
  buildCards,
  buildHistoryMarkdown,
  buildHistoryCards,
  renderMirrors,
};

if (require.main === module) {
  try {
    renderMirrors();
  } catch (err) {
    console.error(`[render-mirrors] 失败：${err.message}`);
    process.exitCode = 1;
  }
}
