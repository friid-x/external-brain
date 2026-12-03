"use strict";

/**
 * recent-candidates.js —— 读取与检索近几天 `_对话候选/YYYY-MM-DD.md` 的只读辅助模块
 *
 * 设计目的：
 *   - 让 brain_briefing / auto-recall-hook / brain_search 能看见最近几天的鲜活对话候选，
 *     而不把草稿直接写进 brain.sqlite 正式档案表。
 *   - 过滤纯工具/通道施工流水线（如 AgentLimb、SnapWC、mcp-server.mjs），除非用户明确问及。
 *   - 逐行经 privacyGuard.checkPrivacy 复核，命中红线一律静默丢弃。
 */

const fs = require("fs");
const path = require("path");

const privacyGuard = require("./privacy-guard");
const brainDb = require("./brain-db");

const MAINT_QUERY_RE = /维护日志|施工日志|瘦身|脚本|重构日志|钩子|mcp|agentlimb|cron|定时任务/i;
const PLUMBING_LINE_RE =
  /mcp-server\.mjs|Profile-|SnapWC|auto-recall-hook|AGENTS\.md\s*§|javascript_eval|AGENTLIMB_CLIENT_NAME|stdio\s+JSON-RPC|4399|x\/player\/v2|定时任务：2026-12-29/i;
// 通用系统运维/施工小节口径：仅在非「维护类查询」时过滤，避免占开场简报额度。
const PLUMBING_SECTION_RE = /止损检查|画像清理|双端分工|规矩微调|检索修复|提案裁决|备份位置/i;
const NOTE_QUOTE_RE = /^>\s*(?:本文件为手记补充|候选\s*[≠!=])/;
const EMPTY_FIELD_RE = /^(?:.{0,12}[：:]\s*)?(?:待补|无|暂无|n\/a)\s*$/i;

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

function clip(text, maxChars) {
  const flat = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  return chars.slice(0, Math.max(0, maxChars - 1)).join("") + "…";
}

function daysAgoLocal(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetMidnight = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Math.floor((todayMidnight - targetMidnight) / 86400000);
}

/**
 * 列出近 days 天内的 `_对话候选/YYYY-MM-DD.md`（按日期降序）；
 * 若近 days 天为空且 fallbackDays > days，则兜底取 fallbackDays 内最新 1 篇。
 */
function listRecentCandidateFiles(vaultDir, days = 2, fallbackDays = 7) {
  const dir = path.join(path.resolve(vaultDir || "."), "_对话候选");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }

  const all = [];
  for (const name of names) {
    const m = String(name).match(/^(\d{4}-\d{2}-\d{2})\.md$/);
    if (!m) continue;
    const diff = daysAgoLocal(m[1]);
    if (diff === null || diff < 0) continue;
    all.push({
      date: m[1],
      diff,
      rel: `_对话候选/${name}`,
      abs: path.join(dir, name),
    });
  }
  all.sort((a, b) => b.date.localeCompare(a.date));

  const primary = all.filter((f) => f.diff < days);
  if (primary.length > 0 || fallbackDays <= days) {
    return fallbackDays <= days ? all.filter((f) => f.diff < days) : primary;
  }

  const fallback = all.filter((f) => f.diff < fallbackDays);
  return fallback.length ? [fallback[0]] : [];
}

/**
 * 按 `## ` 小节拆分候选文件，过滤施工流水线与命中隐私红线的行。
 */
function parseSections(rawText, allowPlumbing = false) {
  const rawLines = String(rawText || "").split(/\r?\n/);
  const sections = [];
  let current = { heading: "日常记录", lines: [] };
  let inNoteQuote = false;

  const flush = () => {
    if (!current.lines.length) return;
    if (
      !allowPlumbing &&
      (PLUMBING_LINE_RE.test(current.heading) || PLUMBING_SECTION_RE.test(current.heading))
    ) {
      return;
    }
    sections.push({ heading: current.heading, lines: current.lines });
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^<!--.*-->$/.test(trimmed)) continue;
    if (/^#\s+\d{4}-\d{2}-\d{2}/.test(trimmed)) continue;
    if (/^#{3,6}\s+/.test(trimmed)) continue; // 三级及以下子标题只是结构杂音
    if (/^---+$/.test(trimmed)) continue; // 分隔线

    if (NOTE_QUOTE_RE.test(trimmed)) {
      inNoteQuote = true;
      continue;
    }
    if (inNoteQuote) {
      if (/^>/.test(trimmed)) continue; // 手记说明性引用块整段跳过
      inNoteQuote = false;
    }

    const headingMatch = trimmed.match(/^##\s+(.+)$/);
    if (headingMatch) {
      flush();
      current = { heading: headingMatch[1].trim(), lines: [] };
      continue;
    }

    const line = trimmed.replace(/^-\s+/, "").trim();
    if (!line) continue;
    if (
      !allowPlumbing &&
      (PLUMBING_LINE_RE.test(line) || PLUMBING_SECTION_RE.test(line))
    ) {
      continue;
    }

    try {
      const check = privacyGuard.checkPrivacy(line);
      if (check && check.blocked) continue;
    } catch (err) {
      continue;
    }

    current.lines.push(line);
  }
  flush();
  return sections;
}

/**
 * 生成最近几天对话候选的精简摘要（用于开场 briefing 与钩子注入）。
 */
function loadRecentCandidateDigest(vaultDir, opts = {}) {
  const days = Math.max(1, Number(opts.days) || 2);
  const maxChars = Math.max(80, Number(opts.maxChars) || 420);
  const files = listRecentCandidateFiles(vaultDir, days, 7);
  if (!files.length) return { files: [], items: [], text: "" };

  const items = [];
  const seenHeadings = new Set();
  const outLines = [];
  let usedChars = 0;

  for (const file of files) {
    let raw = "";
    try {
      raw = fs.readFileSync(file.abs, "utf8");
    } catch (err) {
      continue;
    }

    const sections = parseSections(raw, false).slice().reverse();
    for (const sec of sections) {
      const dedupKey = `${file.date}:${sec.heading}`;
      if (seenHeadings.has(dedupKey)) continue;
      seenHeadings.add(dedupKey);

      const summary = clip(sec.lines[0], 65);
      const line = `- [${file.date}] ${sec.heading}：${summary}`;
      const lineChars = Array.from(line).length + (outLines.length ? 1 : 0);
      if (usedChars + lineChars > maxChars) {
        if (!outLines.length) {
          const clipped = clip(line, maxChars);
          outLines.push(clipped);
          items.push({ date: file.date, heading: sec.heading, summary });
        }
        return {
          files: files.map((f) => f.rel),
          items,
          text: outLines.join("\n"),
        };
      }
      outLines.push(line);
      usedChars += lineChars;
      items.push({ date: file.date, heading: sec.heading, summary });
    }
  }

  return {
    files: files.map((f) => f.rel),
    items,
    text: outLines.join("\n"),
  };
}

// ---------- 顶层正式日记：开场摘要 + 实时检索（只读，不入库） ----------

/** 只列顶层 `日记/YYYY-MM-DD-*.md`，不递归子目录；日期降序、同日 mtime 降序。 */
function listRecentDiaryFiles(vaultDir, days) {
  const dir = path.join(path.resolve(vaultDir || "."), "日记");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }

  const all = [];
  for (const name of names) {
    const m = String(name).match(/^(\d{4}-\d{2}-\d{2})-.+\.md$/i);
    if (!m) continue;
    const diff = daysAgoLocal(m[1]);
    if (diff === null || diff < 0 || diff >= days) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(path.join(dir, name)).mtimeMs;
    } catch (err) {
      mtimeMs = 0;
    }
    all.push({
      date: m[1],
      diff,
      mtimeMs,
      name,
      rel: `日记/${name}`,
      abs: path.join(dir, name),
    });
  }
  all.sort((a, b) => b.date.localeCompare(a.date) || b.mtimeMs - a.mtimeMs);
  return all;
}

function diaryTitle(file) {
  const raw = String(file.name || "")
    .replace(/^\d{4}-\d{2}-\d{2}-/, "")
    .replace(/\.md$/i, "")
    .trim();
  return raw || file.date;
}

function privacyBlocked(text) {
  try {
    const check = privacyGuard.checkPrivacy(String(text || ""));
    return Boolean(check && check.blocked);
  } catch (err) {
    return true; // 防火墙异常时保守跳过
  }
}

/** 统一清理一行正文：去标记、去空字段、去元数据，逐行过隐私防火墙。 */
function cleanDiaryLine(trimmed) {
  if (!trimmed) return "";
  if (/^#{1,6}\s+/.test(trimmed)) return "";
  if (/^>/.test(trimmed)) return "";
  if (/^---+$/.test(trimmed)) return "";
  if (/^tags\s*:/i.test(trimmed)) return "";
  if (/\[\[[^\]]+\]\]/.test(trimmed)) return "";

  let line = trimmed.replace(/^-\s+/, "").trim();
  if (!line || EMPTY_FIELD_RE.test(line)) return "";
  line = line.replace(/\*\*/g, "").replace(/==/g, "").trim();
  if (!line || privacyBlocked(line)) return "";
  return line;
}

/** 日记正文行（跳过标题 / 引用 / 注释 / 分隔线 / tags / 附件 / 空字段）。 */
function collectDiaryBodyLines(raw) {
  const out = [];
  let inComment = false;
  let inNoteQuote = false;
  for (const rawLine of String(raw || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/<!--/.test(trimmed)) {
      if (!/-->/.test(trimmed)) inComment = true;
      continue;
    }
    if (inComment) {
      if (/-->/.test(trimmed)) inComment = false;
      continue;
    }
    if (NOTE_QUOTE_RE.test(trimmed)) {
      inNoteQuote = true;
      continue;
    }
    if (inNoteQuote) {
      if (/^>/.test(trimmed)) continue;
      inNoteQuote = false;
    }
    const line = cleanDiaryLine(trimmed);
    if (line) out.push(line);
  }
  return out;
}

/**
 * 近 days 天顶层正式日记的精简摘要（开场 briefing 用）。
 * 标题与每行正文均过隐私防火墙，命中红线静默跳过。
 */
function loadRecentDiaryDigest(vaultDir, opts = {}) {
  const days = Math.max(1, Number(opts.days) || 7);
  const maxItems = Math.max(1, Number(opts.maxItems) || 5);
  const maxChars = Math.max(80, Number(opts.maxChars) || 650);
  const files = listRecentDiaryFiles(vaultDir, days);
  if (!files.length) return { files: [], items: [], text: "" };

  const items = [];
  const outLines = [];
  let usedChars = 0;

  for (const file of files) {
    if (items.length >= maxItems) break;
    const title = diaryTitle(file);
    if (privacyBlocked(title)) continue;

    let raw = "";
    try {
      raw = fs.readFileSync(file.abs, "utf8");
    } catch (err) {
      continue;
    }
    const bodyLines = collectDiaryBodyLines(raw);
    if (!bodyLines.length) continue;

    const summary = clip(
      bodyLines.slice(0, 3).map((line) => clip(line, 42)).join("；"),
      125
    );
    if (!summary) continue;

    const line = `- [${file.date}] ${title}：${summary}`;
    const lineChars = Array.from(line).length + (outLines.length ? 1 : 0);
    if (usedChars + lineChars > maxChars) {
      if (!outLines.length) {
        outLines.push(clip(line, maxChars));
        items.push({ rel: file.rel, date: file.date, title, summary });
      }
      break;
    }
    outLines.push(line);
    usedChars += lineChars;
    items.push({ rel: file.rel, date: file.date, title, summary });
  }

  return { files: files.map((f) => f.rel), items, text: outLines.join("\n") };
}

/** 按 `## ` / `### ` 拆节；无小节则整篇作一节。 */
function splitDiarySections(raw) {
  const sections = [];
  let current = { heading: "", lines: [] };
  for (const rawLine of String(raw || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/<!--/.test(trimmed)) continue;

    const m = trimmed.match(/^#{2,3}\s+(.+)$/);
    if (m) {
      if (current.lines.length) sections.push(current);
      current = { heading: m[1].trim(), lines: [] };
      continue;
    }
    const line = cleanDiaryLine(trimmed);
    if (line) current.lines.push(line);
  }
  if (current.lines.length) sections.push(current);
  if (!sections.length) sections.push({ heading: "", lines: [] });
  return sections;
}

/**
 * 近 days 天顶层正式日记实时检索：按小节判定命中，
 * blockTerms 只跳过命中的那一节，绝不整篇误杀。
 */
function searchRecentDiaries(vaultDir, query, opts = {}) {
  const days = Math.max(1, Number(opts.days) || 7);
  const maxResults = Math.max(1, Number(opts.maxResults) || 3);
  const blockTerms = Array.isArray(opts.blockTerms) ? opts.blockTerms.filter(Boolean) : [];
  const terms = extractQueryTerms(query);
  if (!terms.length) return [];

  const files = listRecentDiaryFiles(vaultDir, days);
  const hits = [];
  const seen = new Set();

  for (const file of files) {
    const title = diaryTitle(file);
    if (privacyBlocked(title)) continue;
    if (blockTerms.some((term) => title.includes(term))) continue; // 标题命中才整篇跳过

    let raw = "";
    try {
      raw = fs.readFileSync(file.abs, "utf8");
    } catch (err) {
      continue;
    }

    for (const sec of splitDiarySections(raw)) {
      if (privacyBlocked(sec.heading)) continue;
      const cleanLines = sec.lines.filter((line) => !privacyBlocked(line));
      const body = cleanLines.join(" ");
      // 单节过滤：无关段落提到否决词，只丢这一节，其他节照常参与。
      if (blockTerms.some((term) => `${sec.heading} ${body}`.includes(term))) continue;

      const combined = `${title} ${sec.heading} ${body}`;
      const lowerCombined = combined.toLowerCase();
      let tokenSet;
      try {
        tokenSet = new Set(String(brainDb.tokenizeZh(combined) || "").toLowerCase().split(/\s+/));
      } catch (err) {
        tokenSet = new Set();
      }
      const matched = terms.filter((t) => tokenSet.has(t) || lowerCombined.includes(t));
      if (!matched.some((t) => Array.from(t).length >= 2)) continue;

      const key = `${file.rel}#${sec.heading}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const recencyBonus = (days - Math.min(days, file.diff)) * 0.02;
      const matchRatio = matched.length / terms.length + recencyBonus;
      hits.push({
        rel: file.rel,
        date: file.date,
        title,
        section: sec.heading,
        snippet: clip(
          `${sec.heading ? sec.heading + "：" : ""}${cleanLines.join("；")}`,
          110
        ),
        matched,
        matchRatio,
      });
    }
  }

  hits.sort((a, b) => b.matchRatio - a.matchRatio || b.date.localeCompare(a.date));
  return hits.slice(0, maxResults);
}

function extractQueryTerms(query) {
  let tokenized = "";
  try {
    tokenized = brainDb.tokenizeZh(String(query || ""));
  } catch (err) {
    tokenized = String(query || "");
  }
  const terms = [];
  for (const part of String(tokenized || "").split(/\s+/)) {
    const t = part.trim().toLowerCase();
    if (!t || t.length < 2) continue;
    if (STOP_TERMS.has(t)) continue;
    if (!terms.includes(t)) terms.push(t);
  }
  return terms;
}

/**
 * 在最近 30 天 `_对话候选` 中按小节检索（词面 + 分词覆盖，带严格底线防负例误报）。
 */
function searchRecentCandidates(vaultDir, query, opts = {}) {
  const days = Math.max(1, Number(opts.days) || 30);
  const maxResults = Math.max(1, Number(opts.maxResults) || 3);
  const terms = extractQueryTerms(query);
  if (!terms.length) return [];

  const allowPlumbing = MAINT_QUERY_RE.test(String(query || ""));
  const files = listRecentCandidateFiles(vaultDir, days, days);
  const hits = [];
  const seen = new Set();

  for (const file of files) {
    let raw = "";
    try {
      raw = fs.readFileSync(file.abs, "utf8");
    } catch (err) {
      continue;
    }

    const sections = parseSections(raw, allowPlumbing);
    for (const sec of sections) {
      const combined = `${sec.heading} ${sec.lines.join(" ")}`;
      const lowerCombined = combined.toLowerCase();
      let tokenSet;
      try {
        tokenSet = new Set(String(brainDb.tokenizeZh(combined) || "").toLowerCase().split(/\s+/));
      } catch (err) {
        tokenSet = new Set();
      }

      const matched = terms.filter((t) => tokenSet.has(t) || lowerCombined.includes(t));
      const minMatch = terms.length >= 4 ? 2 : 1;
      if (matched.length < minMatch) continue;
      if (!matched.some((t) => Array.from(t).length >= 2)) continue;

      const dedupKey = `${file.rel}#${sec.heading}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const recencyBonus = (days - Math.min(days, file.diff)) * 0.02;
      const matchRatio = matched.length / terms.length + recencyBonus;

      hits.push({
        rel: file.rel,
        date: file.date,
        section: sec.heading,
        snippet: clip(`${sec.heading}：${sec.lines.join("；")}`, 110),
        matched,
        matchRatio,
      });
    }
  }

  hits.sort((a, b) => b.matchRatio - a.matchRatio || b.date.localeCompare(a.date));
  return hits.slice(0, maxResults);
}

const REVIEW_STATE_REL = path.join(".scripts", "state", "review-checkpoint.json");

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function addDaysLocal(dateStr, deltaDays) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const base = m
    ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    : new Date();
  base.setDate(base.getDate() + Number(deltaDays || 0));
  const p = (n) => String(n).padStart(2, "0");
  return `${base.getFullYear()}-${p(base.getMonth() + 1)}-${p(base.getDate())}`;
}

function readReviewState(vaultDir) {
  const file = path.join(path.resolve(vaultDir || "."), REVIEW_STATE_REL);
  const empty = { last_reviewed_at: null, snoozed_until: null };
  try {
    if (!fs.existsSync(file)) return empty;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return empty;
    return {
      last_reviewed_at: parsed.last_reviewed_at ? String(parsed.last_reviewed_at) : null,
      snoozed_until: parsed.snoozed_until ? String(parsed.snoozed_until) : null,
    };
  } catch (err) {
    return empty;
  }
}

function writeReviewState(vaultDir, state) {
  const file = path.join(path.resolve(vaultDir || "."), REVIEW_STATE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    last_reviewed_at: state && state.last_reviewed_at ? String(state.last_reviewed_at) : null,
    snoozed_until: state && state.snoozed_until ? String(state.snoozed_until) : null,
    updated_at: new Date().toISOString(),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
  return payload;
}

function listCandidateSectionsSince(vaultDir, sinceDate, maxDays = 30) {
  const files = listRecentCandidateFiles(vaultDir, maxDays, maxDays).filter(
    (f) => !sinceDate || f.date > sinceDate
  );
  const items = [];
  const seen = new Set();

  for (const file of files) {
    let raw = "";
    try {
      raw = fs.readFileSync(file.abs, "utf8");
    } catch (err) {
      continue;
    }
    const sections = parseSections(raw, false).slice().reverse();
    for (const sec of sections) {
      const key = `${file.date}:${sec.heading}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        date: file.date,
        rel: file.rel,
        heading: sec.heading,
        summary: clip(sec.lines[0], 70),
      });
    }
  }
  return items;
}

function getReviewPromptState(vaultDir, pendingProposalCount = 0) {
  const state = readReviewState(vaultDir);
  const today = todayLocal();
  const pending = Math.max(0, Number(pendingProposalCount) || 0);
  const sections = listCandidateSectionsSince(vaultDir, state.last_reviewed_at, 30);

  let daysSinceReview = 0;
  if (state.last_reviewed_at) {
    daysSinceReview = Math.max(0, daysAgoLocal(state.last_reviewed_at) || 0);
  } else if (sections.length) {
    const oldestDate = sections[sections.length - 1].date;
    daysSinceReview = Math.max(0, daysAgoLocal(oldestDate) || 0);
  }

  const snoozed = Boolean(state.snoozed_until && today <= state.snoozed_until);
  const due =
    !snoozed &&
    (pending >= 3 ||
      (daysSinceReview >= 7 && (pending > 0 || sections.length >= 3)) ||
      sections.length >= 6);

  return {
    due,
    snoozed,
    pending_proposals: pending,
    new_candidates: sections.length,
    days_since_review: daysSinceReview,
    last_reviewed_at: state.last_reviewed_at,
    snoozed_until: state.snoozed_until,
    sample_items: sections.slice(0, 5),
  };
}

module.exports = {
  MAINT_QUERY_RE,
  PLUMBING_LINE_RE,
  PLUMBING_SECTION_RE,
  REVIEW_STATE_REL,
  todayLocal,
  addDaysLocal,
  readReviewState,
  writeReviewState,
  listRecentCandidateFiles,
  listCandidateSectionsSince,
  getReviewPromptState,
  loadRecentCandidateDigest,
  searchRecentCandidates,
  loadRecentDiaryDigest,
  searchRecentDiaries,
};
