#!/usr/bin/env node
"use strict";

/**
 * user-prompt-recall-hook.js —— 通用 UserPromptSubmit 自动召回钩子
 *
 * 协议（Claude Code / CodeBuddy / WorkBuddy 通用）：
 *   stdin  : { hook_event_name: "UserPromptSubmit", prompt: "...", cwd: "...", session_id: "..." }
 *   stdout : 触发 -> { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "..." } }
 *            跳过 -> {}
 *
 * 设计约束：
 *   1. 只读本库 brain.sqlite（仅 SELECT，不写库）；读不到自动降级读库根 _否决.md / _近期.md。
 *   2. 库根由 __dirname 动态推导；cwd 不在本库内（或未传 cwd）才触发，不写死任何绝对路径。
 *   3. 纯闲聊 / 极短应答直接跳过，避免每次开口都塞一堆上下文。
 *   4. 任何异常都输出 {}，绝不阻塞对话。无调试日志写盘。
 */

const fs = require("fs");
const path = require("path");

const VAULT = path.resolve(__dirname, "..");
const VETO_FILE = path.join(VAULT, "_否决.md");
const RECENT_FILE = path.join(VAULT, "_近期.md");

const INJECT_LIMIT = 1350;
const MIN_SCORE = 6.5;
const PERSONAL_MIN_SCORE = 5.5;
const STALE_HOURS = 48;

// 只保留通用个人线索词，不含任何特定职业 / 场景 / 设备词汇
const PERSONAL_CUE_RE = /我|以前|之前|上次|最近|记得|未来|决定|工作|健康|计划|该怎么/;
const SMALL_TALK_RE = /^(你好|您好|嗨|哈喽|早|早安|早上好|午安|晚上好|晚安|在吗|在不在|hello|hi|hey|yo|嗯|嗯嗯|好|好的|行|行吧|可以|收到|明白|知道了|ok|okay|thx|thanks|谢谢|感谢|辛苦了|哈哈|哈哈哈|666|牛|👌|👍)[！!。.~～，,\s]*$/i;

const STOP_TERMS = new Set([
  "我的", "你的", "他的", "她的", "我们", "你们", "他们", "自己",
  "这次", "一次", "一下", "一些", "一直", "一样", "这样", "那样",
  "这些", "那些", "什么", "怎么", "怎样", "为什么", "哪个", "哪些",
  "哪里", "多少", "时候", "现在", "目前", "最近", "之前", "以后",
  "之后", "后来", "因为", "所以", "但是", "如果", "虽然", "不过",
  "其实", "可能", "应该", "需要", "已经", "还是", "还有", "就是",
  "不是", "没有", "一个", "两个", "几个", "可以", "出来", "起来",
  "下来", "上去", "下去", "到了", "觉得", "开始", "打算", "准备",
  "地方", "东西", "是不是", "是不", "这个", "那个", "如何", "今天",
  "昨天", "明天", "跟你", "跟我", "到底", "最后", "首先", "然后",
]);

let brain = null;
try {
  brain = require("./lib/brain-db");
} catch (err) {
  brain = null;
}

let recentCandidates = null;
try {
  recentCandidates = require("./lib/recent-candidates");
} catch (err) {
  recentCandidates = null;
}

let updateStatus = null;
try {
  updateStatus = require("./lib/update-status");
} catch (err) {
  updateStatus = null;
}

function emit(payload) {
  const text = JSON.stringify(payload);
  try {
    fs.writeSync(1, text);
  } catch (err) {
    try {
      process.stdout.write(text);
    } catch (ignored) {
      // ignore
    }
  }
  process.exit(0);
}

function normPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isInVault(cwd) {
  if (!cwd) return true;
  const target = normPath(VAULT);
  const cur = normPath(cwd);
  return cur === target || cur.startsWith(target + "/");
}

function isSmallTalk(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  if (SMALL_TALK_RE.test(s)) return true;
  const bare = s.replace(/[\s\p{P}\p{S}]/gu, "");
  if (bare.length <= 1) return true;
  return false;
}

function hoursSince(dateStr) {
  const matched = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!matched) return null;
  const localMidnight = new Date(
    Number(matched[1]),
    Number(matched[2]) - 1,
    Number(matched[3]),
    0, 0, 0, 0
  );
  return (Date.now() - localMidnight.getTime()) / 3600000;
}

function clip(text, maxLength) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return flat.slice(0, maxLength) + "…";
}

function buildTerms(userText) {
  if (!brain || typeof brain.tokenizeZh !== "function") return [];
  let tokenized = "";
  try {
    tokenized = brain.tokenizeZh(userText);
  } catch (err) {
    return [];
  }
  const terms = [];
  for (const part of String(tokenized || "").split(/\s+/)) {
    const term = part.trim();
    if (!term || term.length < 2) continue;
    if (STOP_TERMS.has(term)) continue;
    if (terms.includes(term)) continue;
    terms.push(term);
    if (terms.length >= 8) break;
  }
  return terms;
}

function readVetoFile() {
  try {
    const text = fs.readFileSync(VETO_FILE, "utf8");
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2).trim())
      .filter(Boolean);
  } catch (err) {
    return [];
  }
}

function readStatusFile() {
  try {
    const text = fs.readFileSync(RECENT_FILE, "utf8");
    const lines = text.split(/\r?\n/).map((line) => line.trim());
    if (lines.slice(0, 4).some((line) => line.includes("现状未知"))) return null;
    const stamped =
      (text.match(/最后更新：(\d{4}-\d{2}-\d{2})/) || [])[1] ||
      (text.match(/最新状态：(\d{4}-\d{2}-\d{2})/) || [])[1];
    if (!stamped) return null;
    const elapsed = hoursSince(stamped);
    if (elapsed === null || elapsed > STALE_HOURS) return null;
    const bullet = lines.find((line) => line.startsWith("- "));
    return bullet ? bullet.slice(2).trim() : null;
  } catch (err) {
    return null;
  }
}

function readVersionNotice() {
  if (!updateStatus) return null;
  try {
    const status = updateStatus.readUpdateStatus(VAULT);
    return updateStatus.formatUpdateNotice(status, VAULT);
  } catch (err) {
    return null;
  }
}

// 后台顺手刷新版本缓存：不等待、不打印、失败静默。24h 节流由脚本自己保证。
function refreshUpdateCache() {
  try {
    const script = path.join(__dirname, "check-update.js");
    if (!fs.existsSync(script)) return;
    const child = require("child_process").spawn(process.execPath, [script], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: VAULT,
    });
    child.unref();
  } catch (err) {
    // 刷不上就等下次，绝不阻塞对话
  }
}

function searchChunks(db, terms) {
  const empty = { terms, hitCount: 0, topScore: 0, items: [] };
  if (!terms.length) return empty;

  const match = terms.map((term) => `"${String(term).replace(/"/g, '""')}"`).join(" OR ");

  const countRow = db
    .prepare(
      "SELECT COUNT(DISTINCT c.parent_id) AS n " +
        "FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid " +
        "WHERE chunks_fts MATCH ?"
    )
    .get(match);

  const rows = db
    .prepare(
      "SELECT c.parent_id, c.parent_type, c.display_ref, c.chunk_text, c.tokenized_text, c.tier_weight, " +
        "bm25(chunks_fts) AS bm " +
        "FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid " +
        "WHERE chunks_fts MATCH ? ORDER BY bm LIMIT 60"
    )
    .all(match);

  // 核心主题卡 / 决定切片优先捞出，避免被日常日志淹没
  const cardRows = db
    .prepare(
      "SELECT c.parent_id, c.parent_type, c.display_ref, c.chunk_text, c.tokenized_text, c.tier_weight, " +
        "bm25(chunks_fts) AS bm " +
        "FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid " +
        "WHERE chunks_fts MATCH ? AND c.parent_type IN ('topic', 'decision') ORDER BY bm LIMIT 15"
    )
    .all(match);

  const seen = new Set();
  const allRows = [...cardRows, ...rows].filter((r) => {
    const k = `${r.parent_type}:${r.parent_id}:${(r.chunk_text || "").slice(0, 40)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const docs = new Map();
  for (const row of allRows) {
    const ref = String(row.display_ref || "");
    if (/隐私|隔离|REDACTED|quarantine/i.test(ref)) continue;
    if (ref.includes("维护日志")) continue;
    const tokenSet = new Set(String(row.tokenized_text || "").split(/\s+/));
    const matched = terms.filter((term) => tokenSet.has(term));
    if (!matched.length) continue;

    const rawTier = Number(row.tier_weight) || 1;
    const isCore = row.parent_type === "topic" || row.parent_type === "decision" || rawTier > 1.2;
    const isDump = ref.includes("context_export") || ref.includes("图谱");
    const weight = isCore ? 1.45 : (isDump ? 0.65 : Math.min(1, Math.max(0.2, rawTier)));

    let rankScore = (matched.length / terms.length) * 10;
    if (ref && matched.some((term) => ref.includes(term))) rankScore += 2.0;
    rankScore = Math.round(rankScore * weight * 10) / 10;
    const displayScore = Math.min(10, rankScore);

    const key = `${row.parent_type || "src"}:${row.parent_id || ref}`;
    const previous = docs.get(key);
    if (!previous || rankScore > previous.rankScore) {
      docs.set(key, { ref, rankScore, score: displayScore, text: String(row.chunk_text || "") });
    }
  }

  const items = [...docs.values()]
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, 3);
  return {
    terms,
    hitCount: Number(countRow && countRow.n ? countRow.n : 0),
    topScore: items.length ? items[0].score : 0,
    items,
  };
}

function loadContext(terms) {
  const ctx = {
    vetoes: [],
    statusText: null,
    recentDigest: null,
    pendingProposals: [],
    versionNotice: readVersionNotice(),
    search: null,
  };
  let db = null;

  try {
    if (!brain) throw new Error("brain-db unavailable");
    const dbPath = brain.getDbPath();
    if (!fs.existsSync(dbPath)) throw new Error("brain.sqlite missing");
    db = brain.openBrainDb(dbPath);

    const vetoRows = db
      .prepare("SELECT item FROM vetoes WHERE active = 1 ORDER BY id")
      .all();
    ctx.vetoes = vetoRows.map((row) => String(row.item || "").trim()).filter(Boolean);

    const statusRows = db
      .prepare(
        "SELECT event_date, category, summary FROM status_log " +
          "ORDER BY event_date DESC, id DESC LIMIT 1"
      )
      .all();
    const latest = statusRows[0];
    if (latest) {
      const elapsed = hoursSince(latest.event_date);
      if (elapsed !== null && elapsed <= STALE_HOURS) {
        ctx.statusText = `${latest.event_date}｜${latest.category}｜${latest.summary}`;
      }
    }

    ctx.search = searchChunks(db, terms);

    try {
      ctx.pendingProposals = db
        .prepare(
          "SELECT id, proposal_type, summary_one_line FROM proposals " +
            "WHERE status = 'pending' ORDER BY id DESC LIMIT 3"
        )
        .all();
    } catch (err) {
      ctx.pendingProposals = [];
    }
  } catch (err) {
    // 读库失败：全部走文件降级
  } finally {
    if (db) {
      try {
        db.close();
      } catch (err) {
        // ignore
      }
    }
  }

  if (!ctx.vetoes.length) ctx.vetoes = readVetoFile();
  if (!ctx.statusText) ctx.statusText = readStatusFile();

  if (recentCandidates) {
    try {
      ctx.recentDigest = recentCandidates.loadRecentCandidateDigest(VAULT, {
        days: 2,
        maxChars: 240,
      });
    } catch (err) {
      ctx.recentDigest = null;
    }
  }

  return ctx;
}

function buildMessage(ctx, userText) {
  const lines = [];

  lines.push("【外置大脑真库自动召回｜优先级高于客户端自带历史画像，冲突时一律以本库为准】");

  lines.push("");
  lines.push("【硬否决红线】（命中即不得推荐、不得展开）");
  if (ctx.vetoes.length) {
    for (const item of ctx.vetoes) lines.push(`- ${item}`);
  } else {
    lines.push("- （否决表读取失败：按库根 _否决.md 执行，不得放开）");
  }

  if (ctx.statusText) {
    lines.push("");
    lines.push(`【最近状态】${ctx.statusText}`);
  }

  if (ctx.versionNotice) {
    lines.push("");
    lines.push(ctx.versionNotice);
  }

  if (ctx.recentDigest && ctx.recentDigest.text) {
    lines.push("");
    lines.push("【近两天聊过】");
    lines.push(ctx.recentDigest.text);
  }

  const hasPersonalCue = PERSONAL_CUE_RE.test(userText);
  const gate = hasPersonalCue ? PERSONAL_MIN_SCORE : MIN_SCORE;
  const search = ctx.search;

  if (search && search.items.length && search.topScore >= gate) {
    lines.push("");
    lines.push("【库内线索 · 开口前自动匹配】");
    for (const item of search.items) {
      lines.push(`- ${item.ref}（${item.score} 分）：${clip(item.text, 90)}`);
    }
  } else if (hasPersonalCue) {
    lines.push("");
    lines.push(
      `【内部检索提示】库内约匹配 ${search ? search.hitCount : 0} 篇（最高 ${
        search ? search.topScore : 0
      } 分），需要更多细节时静默调用 brain_search；不要向用户报篇数和分数，严禁编造。`
    );
  }

  if (ctx.pendingProposals && ctx.pendingProposals.length > 0) {
    lines.push("");
    lines.push(`【顺路审核提醒】当前有 ${ctx.pendingProposals.length} 条待裁决提案，答完正事后顺口提一句让用户决定过或打回（不催）：`);
    for (const p of ctx.pendingProposals) {
      lines.push(`- #${p.id} [${p.proposal_type}] ${clip(p.summary_one_line, 60)}`);
    }
  }

  lines.push("");
  lines.push("说明：与当前问题无关则忽略，不得据此编造事实；重要长期偏好变化请走 brain_propose。");

  const now = new Date();
  const dayStamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
  const heartbeat = `〔自动召回钩子 ${dayStamp} 正常〕`;
  const body = lines.join("\n");
  const full = `${body}\n${heartbeat}`;
  const fullChars = Array.from(full);
  if (fullChars.length <= INJECT_LIMIT) return full;

  const reserve = Array.from(heartbeat).length + 10;
  const clippedBody = Array.from(body).slice(0, Math.max(0, INJECT_LIMIT - reserve)).join("");
  return `${clippedBody}\n…（已截断）\n${heartbeat}`;
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch (err) {
    raw = "";
  }

  let input;
  try {
    input = JSON.parse(raw || "{}") || {};
  } catch (err) {
    emit({});
    return;
  }

  if (!isInVault(input.cwd)) {
    emit({});
    return;
  }

  const userText = String(input.prompt || input.lastUserInput || "").trim();
  if (isSmallTalk(userText)) {
    emit({});
    return;
  }

  refreshUpdateCache();
  const terms = buildTerms(userText);
  const ctx = loadContext(terms);
  const text = buildMessage(ctx, userText);

  emit({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: text,
    },
  });
}

try {
  main();
} catch (err) {
  emit({});
}
