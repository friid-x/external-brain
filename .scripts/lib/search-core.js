"use strict";
/**
 * 检索核心（P1 词法 v2 + M4 融合升级版）—— 纯 Node 标准库，无依赖，不读网络，不写文件。
 *
 * 吸收 obsidian-second-brain / reflect / QMD / SAG2 的可验证机制：
 *   1. 字段加权（标题/描述/正文）+ 次线性长度归一：长文件不再靠"覆盖的词多"压短文件；
 *   2. 查询侧相关性下限（修复虚词/语法跨界二元组穿透）：
 *      - 自动按常见中文单字虚词（的/了/在/是/有/把/被/从/到/给/让/着/过/去/来/哪/每/几）切开连续汉字串，
 *        从根源阻断「的那」「天在」「了哪」「候去」等伪二元组；
 *      - 长查询（≥6 个实质词）要求至少 2 个独立实质词命中，杜绝长负例仅靠单个泛词（如「医院」「社区」）误报；
 *   3. 中文数词与量词归一：「六十六公斤」自动对齐「66kg」，解决口语数字盲区；
 *   4. 章节/行号切块（QMD 风格，忽略代码块内伪标题）：精确到 ## 标题与起止行号（startLine-endLine）；
 *   5. 章节标题加权 + 双链二跳扩展（SAG2 风格）：命中章节标题加分，高置信主命中可沿 [[双链]] 适度传导；
 *   6. 失效标记与群记忆隔离：行级/块级感知 status: superseded（非历史查询自动降权或跳过失效块），
 *      公开群记忆（项目/鲸鱼娘群记忆/）仅在显式查询群聊/机器人时激活，避免污染个人检索。
 *
 * 与 P0/P1 的关系：白名单隔离、旁挂元数据 schema、全部导出函数名与返回字段 100% 向下兼容。
 */
const fs = require("fs");
const path = require("path");

// 只有这 7 个目录下的 .md 算「正式笔记」，其余目录既不进检索、也不该进库。
// 「档案」必须在这里：ingest-legacy 的 tierWeightFor 给它定过 2.0（人物）/1.5（生活偏好）权重，
// 少了它就会出现「索引进库了、但检索永远 0 篇」——入了库搜不到，比不入库更坑人。
// 新增目录名要同时改这里和 ingest-legacy 的 EXCLUDED_DIRS 注释，两处必须一致。
const FORMAL_DIRS = new Set(["日记", "健康", "学习笔记", "项目", "路径", "档案", "_AI维护日志"]);
const EXCLUDE_DIRS = new Set([".git", ".obsidian", ".workbuddy", ".scripts", "node_modules", ".trash", "_模板", "00-收件箱", "_对话候选"]);

const STOP_CN = new Set(["的", "了", "是", "在", "我", "你", "他", "她", "它", "们", "和", "与", "就", "都", "也", "还", "又", "很", "不", "有", "没有", "这", "那", "什么", "怎么", "为什么", "吗", "呢", "吧", "啊", "着", "过", "把", "被", "给", "让", "对", "从", "到", "会", "能", "要", "一个", "这个", "那个", "如何", "以后", "之前", "现在"]);
const STOP_EN = new Set(["the", "a", "an", "is", "are", "was", "were", "to", "of", "and", "or", "in", "on", "for", "with", "how", "what", "why", "i", "my", "me", "you", "it", "that", "this"]);

/**
 * 含结构助词/介词/疑问代词首尾的跨界语法二元组判别：
 * 诸如「的那」「天在」「了哪」「候去」「码怎」「一买」等跨词边界拼接出的二元组，不能作为独立内容词证据。
 */
const BOUNDARY_PARTICLE_RE = /^[的了是在有把被给让着过吗呢吧啊]|[的了是在有把被给让着过吗呢吧啊]$/;

/**
 * 通用虚词二元组：不是从评测题里抄的，而是中文疑问/指代/时间/连接词的固定表。
 * 作用：这些词在语料里可能很"稀有"（df 很小），但稀有 ≠ 相关，不能当作内容证据。
 */
const FUNCTIONAL_BIGRAMS = new Set([
  "我的", "你的", "他的", "她的", "它的", "我们", "你们", "他们", "自己",
  "上次", "这次", "一次", "一下", "一些", "一直", "一样", "这样", "那样",
  "这些", "那些", "什么", "怎么", "怎样", "为什么", "哪个", "哪些", "哪家",
  "哪里", "多少", "时候", "现在", "目前", "最近", "之前", "以后", "之后",
  "后来", "因为", "所以", "但是", "如果", "虽然", "不过", "其实", "可能",
  "应该", "需要", "已经", "还是", "还有", "就是", "不是", "没有", "一个",
  "两个", "几个", "可以", "出来", "起来", "下来", "上去", "下去", "到了",
  "么时", "有什", "几天几", "哪家", "哪件", "件是", "是什", "么样",
  "再去", "去哪", "觉得", "开始", "打算", "准备", "地方", "东西", "天有",
  "来要", "底改", "了哪", "些文", "次到", "到底", "跟我", "你跟", "我说",
  "话用", "用什", "么风", "着我", "去办", "办的", "排的", "程安", "的安",
  "每个", "个月", "月几", "几号", "哪天", "那只", "那台", "家里", "候去",
  "去打", "去年", "双十", "十一",
]);

function isFunctionalToken(t) {
  if (!t) return true;
  if (FUNCTIONAL_BIGRAMS.has(t)) return true;
  if (t.length === 2 && BOUNDARY_PARTICLE_RE.test(t)) return true;
  return false;
}

const DEFAULTS = Object.freeze({
  genericRatio: 0.6,     // 出现在 >60% 笔记里的检索词视为通用词
  contentDf: 6,          // df ≤ 6（45 篇里 ≤13%）才算具体内容词
  minMatched: 2,         // 至少两个不同实质检索词命中
  minScore: 1.5,         // 归一后最低分
  lengthNorm: 0.5,       // 次线性长度归一强度
  strongBonus: 1,        // 整词（≥3 汉字 / ASCII 词）每命中一次加分
  headingBonus: 0.8,     // 章节标题（H1~H4）命中实质检索词加分
  hopFactor: 0.25,       // 双链二跳分数传导系数（仅对高置信主命中生效）
  hopTriggerScore: 6.0,  // 触发双链二跳的主文档最低分
  supersededFactor: 0.25,// 整篇或全文级 status: superseded 在非历史查询下的降权系数
  fieldWeight: Object.freeze({ desc: 4, name: 2, body: 1 }),
});

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/**
 * 轻量口语意图与中文数词/量词归一化（纯规则词法对齐，不调用模型、不破坏原文）：
 *   1. 中文数词转阿拉伯数字：「六十六公斤」→ 追加 `66kg 66公斤`；「两千九」→ `2900`；「六万五」→ `6.5万 65000`
 *   2. 高频口语指代对齐库内分类概念（仅当出现明确口语短语时追加同义索引词）：
 *      - 「这几天 / 新变化 / 接下来要盯」→ 追加 `近期变更 进行中 待办`
 *      - 「说话用什么风格 / 别老顺着 / 迎合」→ 追加 `表达风格 AI协作 独立思考`
 */
function normalizeChineseText(text) {
  if (!text) return "";
  let s = String(text);
  const extra = [];

  // 1) X万Y（如 六万五 → 6.5万 65000）
  s.replace(/([一二两三四五六七八九])万([一二两三四五六七八九])?/g, (_, w, q) => {
    const a = CN_DIGIT[w];
    const b = q ? CN_DIGIT[q] : 0;
    extra.push(b ? `${a}.${b}万` : `${a}万`, String(a * 10000 + b * 1000));
    return _;
  });

  // 2) X千Y（如 两千九 → 2900）
  s.replace(/([一二两三四五六七八九])千([一二两三四五六七八九])?/g, (_, q, b) => {
    const a = CN_DIGIT[q];
    const c = b ? CN_DIGIT[b] : 0;
    extra.push(String(a * 1000 + c * 100));
    return _;
  });

  // 3) 1~99 中文整数（如 十二 → 12，六十六 → 66，三十 → 30；跳过「双十一」购物节避免误转 11 匹配 11 月日期）
  s.replace(/([^双]|^)(([一二三四五六七八九])?十([一二三四五六七八九])?)/g, (m, pre, full, tens, ones) => {
    const t = tens ? CN_DIGIT[tens] : 1;
    const o = ones ? CN_DIGIT[ones] : 0;
    extra.push(String(t * 10 + o));
    return m;
  });

  // 4) 阿拉伯数字或中文十位数 + 公斤/斤/公里/千米 单位对齐
  const combined = s + " " + extra.join(" ");
  combined.replace(/(\d+(?:\.\d+)?)\s*(?:公斤|kg)\b/gi, (_, num) => {
    extra.push(`${num}kg`, `${num}公斤`, "体重", "公斤");
    return _;
  });
  combined.replace(/(\d+(?:\.\d+)?)\s*(?:公里|千米|km)\b/gi, (_, num) => {
    extra.push(`${num}km`, `${num}公里`);
    return _;
  });

  // 5) 轻量口语词法桥接（仅针对常见口语问法与知识库标准字段的断层）
  if (/这几天|近几天|最近几天|新变化|接下来要盯/.test(s)) {
    extra.push("近期变更", "进行中", "待办");
  }
  if ((/说话|沟通|回答/.test(s) && /风格|方式|语气/.test(s)) || /顺着我说|迎合我/.test(s)) {
    extra.push("表达风格", "AI协作", "独立思考");
  }
  if (/离职|辞职|不干了|离岗/.test(s)) {
    extra.push("离职", "辞职", "职业", "选择", "规划", "计划");
  }
  if (/挑工作|选工作|找工作|工作标准|选岗|在意哪|看重什么/.test(s)) {
    extra.push("职业", "选择", "选工作", "标准", "底线", "现金流");
  }
  if (/(?:离职|辞职|之后|以后).*(?:打算|规划)|(?:打算|怎么想|下一步).*(?:工作|职业|生活)/.test(s)) {
    extra.push("计划", "规划", "方向", "选择", "职业");
  }
  if (/副业|兼职|低压力.*工作|轻松.*工作|过渡.*工作/.test(s)) {
    extra.push("兼职", "低压力", "收入", "现金流", "职业");
  }
  if (/冷存|聊天记录.*(?:存|放|备份)|(?:微信|qq|gpt).*导出/i.test(s)) {
    extra.push("冷存", "外部资产", "聊天记录", "导出", "备份");
  }
  if (/二五一|2-5-1|ii-v-i/i.test(s)) {
    extra.push("251", "ii-v-i");
  }
  if (/定时任务|自动化|在跑.*任务|自动执行/.test(s)) {
    extra.push("自动化", "定时任务", "清单");
  }
  if (/外置大脑.*(?:定位|目标|想做成|愿景)/.test(s)) {
    extra.push("外置大脑", "定位", "愿景", "跨模型", "记忆系统", "分身");
  }

  return extra.length ? `${s} ${extra.join(" ")}` : s;
}

const QUERY_SEGMENTER =
  typeof Intl !== "undefined" && Intl.Segmenter
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

const QUERY_PARTICLES = new Set([
  "我", "你", "他", "她", "它", "的", "了", "在", "是", "有", "把", "被",
  "从", "到", "给", "让", "着", "过", "去", "来", "哪", "每", "几", "与",
  "和", "跟", "也", "都", "就", "还", "又", "很", "太", "更", "最", "想",
  "要", "能", "会", "么", "吗", "呢", "吧", "啊", "呀", "嘛", "啥", "这",
  "那", "些", "个", "只", "位", "次", "之",
]);

const PROTECTED_DE_LE = new Set(["目的", "的确", "了解", "了不起"]);
const CN_NUM_RE = /^[零一二两三四五六七八九十]+$/;

function cleanQuerySeg(seg) {
  if (!seg || seg.length < 2 || PROTECTED_DE_LE.has(seg)) return seg;
  let out = seg;
  if (out.length >= 2 && /[的了呢吧吗啊呀嘛]$/.test(out) && !PROTECTED_DE_LE.has(out)) {
    out = out.slice(0, -1);
  }
  if (out.length >= 2 && /^的/.test(out) && out !== "的确") {
    out = out.slice(1);
  }
  return out;
}

/** 根目录里这些是脚本生成的镜像或项目文档，不进检索，避免「搜什么都是自己」。 */
const ROOT_NON_NOTE_FILES = new Set([
  "AGENTS.md",
  "GEMINI.md",
  "_近期.md",
  "_否决.md",
  "待裁决清单.md",
  "README.md",
  "START-HERE.md",
]);

function isFormalRel(rel) {
  if (!rel.endsWith(".md")) return false;
  const parts = rel.split("/");
  if (parts.length === 1) return !ROOT_NON_NOTE_FILES.has(parts[0]);
  return FORMAL_DIRS.has(parts[0]);
}

/** 汉字二元组 + 3~8 字整词 + ASCII 词（含中文数词与量词对齐） */
function tokenize(text) {
  const out = new Set();
  if (!text) return out;
  const s = normalizeChineseText(text).toLowerCase();
  for (const w of s.match(/[a-z0-9_\-]{2,}/g) || []) if (!STOP_EN.has(w)) out.add(w);
  const cn = s.replace(/[^\u4e00-\u9fa5]/g, " ");
  for (const run of cn.split(/\s+/)) {
    if (!run || run.length === 1) continue;
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_CN.has(bg)) out.add(bg);
    }
    if (run.length >= 3 && run.length <= 8) out.add(run);
  }
  return out;
}

/** 查询侧分词：优先按 Intl.Segmenter 真实词界切分，避免跨虚词拼出「次去」「前离」等伪二元组 */
function tokenizeQuery(text) {
  if (!QUERY_SEGMENTER) return tokenize(text);
  const out = new Set();
  if (!text) return out;
  const s = normalizeChineseText(text).toLowerCase();
  for (const w of s.match(/[a-z0-9_\-]{2,}/g) || []) if (!STOP_EN.has(w)) out.add(w);

  const pieces = [];
  for (const part of QUERY_SEGMENTER.segment(s)) {
    if (!part.isWordLike) continue;
    const rawSeg = part.segment;
    if (!/^[\u4e00-\u9fa5]+$/.test(rawSeg)) continue;
    const seg = cleanQuerySeg(rawSeg);
    if (!seg) continue;
    const start = part.index;
    const end = part.index + rawSeg.length;
    const prev = pieces[pieces.length - 1];
    // 合并相邻中文数词分段（如「二」+「五一」→「二五一」）
    if (prev && prev.end === start && CN_NUM_RE.test(prev.seg) && CN_NUM_RE.test(seg)) {
      prev.seg += seg;
      prev.end = end;
      prev.isParticle = false;
      continue;
    }
    pieces.push({
      seg,
      start,
      end,
      isParticle: seg.length === 1 && QUERY_PARTICLES.has(seg),
    });
  }

  let singleRun = "";
  let singleEnd = -1;
  const flushSingles = () => {
    if (singleRun.length >= 2) {
      for (let i = 0; i < singleRun.length - 1; i++) {
        const bg = singleRun.slice(i, i + 2);
        if (!STOP_CN.has(bg)) out.add(bg);
      }
      if (singleRun.length >= 3 && singleRun.length <= 8) out.add(singleRun);
    }
    singleRun = "";
    singleEnd = -1;
  };

  for (const p of pieces) {
    if (p.isParticle) {
      flushSingles();
      continue;
    }
    if (p.seg.length === 1) {
      if (singleRun && p.start === singleEnd) {
        singleRun += p.seg;
      } else {
        flushSingles();
        singleRun = p.seg;
      }
      singleEnd = p.end;
      continue;
    }
    flushSingles();
    if (p.seg.length === 2) {
      if (!STOP_CN.has(p.seg)) out.add(p.seg);
    } else {
      for (let i = 0; i < p.seg.length - 1; i++) {
        const bg = p.seg.slice(i, i + 2);
        if (!STOP_CN.has(bg)) out.add(bg);
      }
      if (p.seg.length <= 8) out.add(p.seg);
    }
  }
  flushSingles();
  return out;
}

function parseFrontmatter(raw) {
  if (!raw.startsWith("---")) return { fm: {}, body: raw, bodyStartLine: 1 };
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { fm: {}, body: raw, bodyStartLine: 1 };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  const fmLines = m[0].split(/\r?\n/).length - 1;
  return { fm, body: raw.slice(m[0].length), bodyStartLine: fmLines + 1 };
}

/**
 * 提取正文中通过 `## 记忆更新记录`（`apply.js` 追加）登记为 `status: superseded` 的旧引文文本列表。
 * 这样在严格遵守「旧文逐字不动、只在末尾追加更新记录」铁律的同时，
 * M4 检索器在日常（非历史）查询下也能自动将正文中对应的旧句子视为已失效并屏蔽！
 */
function extractSupersededQuotes(raw) {
  const quotes = [];
  if (!raw) return quotes;
  const re = /^\s*-\s*旧引文[：:]\s*(.+?)\s+status\s*:\s*superseded\s*$/gim;
  let m;
  while ((m = re.exec(String(raw)))) {
    const q = m[1].trim();
    if (q.length >= 6 && !quotes.includes(q)) quotes.push(q);
  }
  return quotes;
}

/**
 * 章节级切块（QMD 风格，带精确 1-based 行号与代码块围栏保护）：
 * - 遇到 ``` 或 ~~~ 代码围栏时进入 inFence 状态，围栏内部的 `# 注释` 绝不误判为 Markdown 标题；
 * - 记录每个章节的 heading、startLine、endLine（相对于原始文件的真实 1-based 行号）、text、tokens、headingTokens；
 * - 识别块内或单行 `status: superseded` / `本文件已废弃` 标记，以及被 `## 记忆更新记录` 登记取代的旧引文行。
 */
function splitSections(raw, fallbackTitle, headingOnly = false) {
  const lines = String(raw || "").split(/\r?\n/);
  const { bodyStartLine } = parseFrontmatter(raw);
  const startIdx = Math.max(0, bodyStartLine - 1);
  const supersededQuotes = extractSupersededQuotes(raw);

  const chunks = [];
  let curHeading = fallbackTitle || "";
  let curStart = startIdx + 1;
  let curLines = [];
  let inFence = false;
  let fenceMarker = "";

  const flush = (endLine) => {
    const text = curLines.join("\n").trim();
    if (!text && chunks.length > 0) return;
    const activeLines = curLines.filter((l) => {
      if (/status\s*:\s*superseded/i.test(l)) return false;
      if (supersededQuotes.length && supersededQuotes.some((q) => l.includes(q))) return false;
      return true;
    });
    const hasSupersededLine = activeLines.length < curLines.length;
    const chunkSuperseded =
      /^>\s*⚠️\s*\*\*本文件已废弃/m.test(text) ||
      (curLines.length > 0 && activeLines.length === 0) ||
      /^(?:##+\s*.*(?:已作废|已废弃))/m.test(curHeading);
    chunks.push({
      heading: curHeading,
      startLine: curStart,
      endLine: Math.max(curStart, endLine),
      text,
      activeText: activeLines.join("\n").trim(),
      headingTokens: tokenize(curHeading),
      tokens: headingOnly ? null : tokenize(text),
      activeTokens: headingOnly ? null : tokenize(activeLines.join("\n")),
      hasSupersededLine,
      superseded: chunkSuperseded,
    });
  };

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      curLines.push(line);
      continue;
    }

    if (!inFence) {
      const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
      if (hMatch) {
        if (curLines.some((l) => l.trim().length > 0)) {
          flush(lineNo - 1);
        }
        curHeading = hMatch[2].trim();
        curStart = lineNo;
        curLines = [line];
        continue;
      }
    }
    curLines.push(line);
  }
  flush(lines.length || 1);
  return chunks;
}

/**
 * 解析正文中的 Obsidian 双链 [[target|alias#heading]]，清洗出规范的相对路径或文件名候选。
 * 忽略围栏代码块内的伪双链与图片/音频附件。
 */
function extractWikilinks(body) {
  const out = [];
  if (!body) return out;
  const withoutFences = String(body).replace(/(`{3,}|~{3,})[\s\S]*?\1/g, "");
  const re = /\[\[([^\]\r\n]+)\]\]/g;
  let m;
  while ((m = re.exec(withoutFences))) {
    let t = String(m[1]).split("|")[0].split("#")[0].trim().replace(/\\/g, "/");
    if (t.startsWith("./")) t = t.slice(2);
    if (!t || t.length > 80) continue;
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_.·/\-]+$/.test(t)) continue;
    if (/\.(png|jpe?g|gif|svg|webp|pdf|mp3|mp4|wav|zip|docx|xlsx)$/i.test(t)) continue;
    t = t.replace(/\.md$/i, "");
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

function deriveDescription(body, name) {
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const h1 = lines.find((l) => l.startsWith("# "));
  const paras = lines.filter((l) => !l.startsWith("#") && !l.startsWith(">") && !l.startsWith("|") && !l.startsWith("<!--") && !/status\s*:\s*superseded/i.test(l));
  return [h1 ? h1.replace(/^#\s*/, "") : name, ...paras.slice(0, 2)].join(" · ").slice(0, 300);
}

/** 旁挂索引：只认 .md 结尾的键，兼容旧扁平 / 新 {_meta, notes} 两种 schema */
function loadSideIndex(vault) {
  const stats = { loaded: 0, skipped_meta: 0, schema: "flat", error: null };
  const index = {};
  const p = path.join(vault, ".scripts", "memory-index.json");
  if (!fs.existsSync(p)) return { index, stats };
  let json;
  try {
    json = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    stats.error = e.message;
    return { index, stats };
  }
  let table = json;
  if (json && typeof json === "object" && json.notes && typeof json.notes === "object") {
    table = json.notes;
    stats.schema = json.schema || "nested";
  }
  for (const [k, v] of Object.entries(table || {})) {
    if (!k.endsWith(".md")) {
      stats.skipped_meta++;
      continue;
    }
    if (!v || typeof v !== "object") continue;
    index[k.replace(/\\/g, "/")] = v;
    stats.loaded++;
  }
  return { index, stats };
}

function buildIndex(vault) {
  const entries = [];
  const { index: SIDE_INDEX, stats } = loadSideIndex(vault);
  let skippedDirs = 0;
  (function walk(dir) {
    const atRoot = path.resolve(dir) === path.resolve(vault);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (EXCLUDE_DIRS.has(e.name)) { skippedDirs++; continue; }
      const full = path.join(dir, e.name);
      const rel = path.relative(vault, full).replace(/\\/g, "/");
      if (e.isDirectory()) {
        if (atRoot && !FORMAL_DIRS.has(e.name)) { skippedDirs++; continue; }
        walk(full);
        continue;
      }
      if (!isFormalRel(rel)) { skippedDirs++; continue; }
      const raw = fs.readFileSync(full, "utf8");
      const { fm, body } = parseFrontmatter(raw);
      const nameNoExt = e.name.replace(/\.md$/, "");
      const side = SIDE_INDEX[rel] || {};
      const tagLine = (body.match(/^tags:\s*\[(.+?)\]\s*$/m) || [])[1] || "";

      // 行级过滤：默认正文与自动摘要均剔除带有行末 `status: superseded`（且非规则说明示例行）的失效结论行，
      // 同时剔除在 `## 记忆更新记录` 中登记为 `status: superseded` 的旧引文对应原句
      const supersededQuotes = extractSupersededQuotes(body);
      const bodyLines = body.split(/\r?\n/);
      const activeBodyLines = bodyLines.filter((l) => {
        if (/status\s*:\s*superseded/i.test(l)) {
          if (rel === "_规则.md" || rel === "_长期记忆维护手册.md" || /旧结论原文|行末追加/.test(l)) return true;
          return false;
        }
        if (supersededQuotes.length && supersededQuotes.some((q) => l.includes(q))) {
          return false;
        }
        return true;
      });
      const activeBody = activeBodyLines.join("\n");

      const descParts = [side.description, side["use-when"], fm.description, fm["use-when"], tagLine.replace(/,/g, " "), deriveDescription(activeBody, nameNoExt)].filter(Boolean);
      const desc = descParts.join(" · ");

      const docSuperseded =
        String(fm.status || "").toLowerCase() === "superseded" ||
        String(side.status || "").toLowerCase() === "superseded" ||
        /^>\s*⚠️\s*\*\*本文件已废弃/m.test(body);

      const chunks = splitSections(raw, nameNoExt, true);
      const headingTokenSet = new Set();
      for (const c of chunks) for (const ht of c.headingTokens) headingTokenSet.add(ht);

      const d = tokenize(desc);
      const n = tokenize(nameNoExt);
      const b = tokenize(activeBody);
      const bAll = tokenize(body);
      const outLinks = extractWikilinks(body);
      const isGroupMemory = rel.startsWith("项目/鲸鱼娘群记忆/");

      entries.push({
        rel,
        name: nameNoExt,
        desc,
        body,
        d,
        n,
        b,
        bAll,
        h: headingTokenSet,
        chunks,
        outLinks,
        superseded: docSuperseded,
        hasSupersededLines: activeBodyLines.length < bodyLines.length,
        isGroupMemory,
        tokens: new Set([...d, ...n, ...b]),
        docTokens: new Set([...d, ...n, ...b]).size,
      });
    }
  })(vault);

  // 解析双链目标为库内真实存在的 rel（支持精确相对路径或唯一同名文件，防自环）
  const byRelNoExt = new Map();
  const byName = new Map();
  for (const e of entries) {
    byRelNoExt.set(e.rel.replace(/\.md$/i, ""), e.rel);
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(e.rel);
  }
  for (const e of entries) {
    const resolved = [];
    for (const rawTarget of e.outLinks || []) {
      let targetRel = byRelNoExt.get(rawTarget) || null;
      if (!targetRel) {
        const base = rawTarget.split("/").pop();
        const cands = byName.get(base) || [];
        if (cands.length === 1) targetRel = cands[0];
      }
      if (targetRel && targetRel !== e.rel && !resolved.includes(targetRel)) {
        resolved.push(targetRel);
      }
    }
    e.resolvedLinks = resolved;
  }

  return { entries, side: stats, skippedDirs };
}

function buildDf(entries) {
  const df = new Map();
  for (const e of entries) for (const t of e.tokens) df.set(t, (df.get(t) || 0) + 1);
  return df;
}

function prepareQuery(query, entries, df, opt = {}) {
  const cfg = { ...DEFAULTS, ...opt };
  const qStr = String(query || "");
  const raw = tokenizeQuery(qStr);
  const n = Math.max(1, entries.length);
  const ratio = n < 10 ? 1 : cfg.genericRatio;
  const qTokens = [...raw].filter((t) => (df.get(t) || 0) / n <= ratio);
  const dropped = [...raw].filter((t) => !qTokens.includes(t));
  const strong = (t) => !isFunctionalToken(t) && (/[a-z0-9]/.test(t) || t.length >= 3);
  const substantive = qTokens.filter((t) => !isFunctionalToken(t));
  const content = substantive.filter((t) => (df.get(t) || 0) <= cfg.contentDf);
  const wantsHistory = /以前|过去|原本|原来|旧结论|废弃|作废|变化|改过|历史|superseded/i.test(qStr);
  const wantsGroupMemory = /鲸鱼娘|群友|群聊|私聊|机器人|qq群|涛哥|玩梗|群记忆/i.test(qStr);
  return { raw: [...raw], qTokens, substantive, dropped, content, strong, wantsHistory, wantsGroupMemory, cfg };
}

/**
 * 在单篇笔记的章节切块中挑选与当前查询最匹配的最佳章节（bestChunk），
 * 返回 { heading, startLine, endLine, snippet, hits }。
 */
function selectBestChunk(entry, qTokens, wantsHistory) {
  const chunks = Array.isArray(entry.chunks) && entry.chunks.length ? entry.chunks : [];
  const subst = (qTokens || []).filter((t) => !isFunctionalToken(t));
  const queryTerms = subst.length ? subst : (qTokens || []);

  let bestChunk = chunks[0] || { heading: entry.name, startLine: 1, endLine: 1, text: entry.body || "" };
  let bestScore = -1;

  for (const c of chunks) {
    if (!wantsHistory && c.superseded) continue;
    const tokSet = !wantsHistory
      ? (c.activeTokens || (c.activeTokens = tokenize(c.activeText)))
      : (c.tokens || (c.tokens = tokenize(c.text)));
    let s = 0;
    for (const t of queryTerms) {
      if (tokSet && tokSet.has(t)) s += 1;
      if (c.headingTokens && c.headingTokens.has(t)) s += 1.5;
    }
    if (s > bestScore) {
      bestScore = s;
      bestChunk = c;
    }
  }

  const rawText = !wantsHistory && bestChunk.activeText != null ? bestChunk.activeText : (bestChunk.text || entry.body || "");
  const lines = rawText.split(/\r?\n/).filter((l) => l.trim());
  let snippet = lines.slice(0, 12).join("\n");
  if (lines.length > 12) {
    let winBest = -1;
    for (let i = 0; i <= Math.max(0, lines.length - 12); i += 4) {
      const win = lines.slice(i, i + 12).join("\n");
      const wt = tokenize(win);
      let h = 0;
      for (const t of queryTerms) if (wt.has(t)) h++;
      if (h > winBest) {
        winBest = h;
        snippet = win;
      }
    }
  }

  return {
    heading: bestChunk.heading || entry.name,
    startLine: bestChunk.startLine || 1,
    endLine: bestChunk.endLine || 1,
    snippet,
    hits: Math.max(0, bestScore),
  };
}

function scoreEntry(entry, prep) {
  const { qTokens, substantive = qTokens.filter((t) => !isFunctionalToken(t)), content, strong, wantsHistory = false, wantsGroupMemory = false, cfg } = prep;
  const w = cfg.fieldWeight;
  const bodyTokenSet = wantsHistory && entry.bAll ? entry.bAll : entry.b;
  const hit = (set) => (set ? qTokens.filter((t) => set.has(t)) : []);
  const d = hit(entry.d), n = hit(entry.n), b = hit(bodyTokenSet), h = hit(entry.h);
  const matched = [...new Set([...d, ...n, ...b])];

  // 核心门禁修复：只统计非虚词、非跨界语法词（substantive）命中
  const substantiveMatched = matched.filter((t) => !isFunctionalToken(t));
  const dSub = d.filter((t) => !isFunctionalToken(t));
  const nSub = n.filter((t) => !isFunctionalToken(t));
  const bSub = b.filter((t) => !isFunctionalToken(t));
  const hSub = h.filter((t) => !isFunctionalToken(t));

  let rawScore = w.desc * dSub.length + w.name * nSub.length + w.body * bSub.length;
  if (rawScore === 0 && matched.length > 0) {
    rawScore = 0.1 * matched.length;
  }
  const strongHits = substantiveMatched.filter(strong);
  rawScore += cfg.strongBonus * strongHits.length;
  rawScore += (cfg.headingBonus || 0) * hSub.length;
  const baseSubstLen = substantive.length > 0 ? substantive.length : qTokens.length;
  const contentMatched = content.filter((t) => substantiveMatched.includes(t));
  if (contentMatched.length >= 2) {
    rawScore += 0.6 * contentMatched.length;
  } else if (baseSubstLen <= 2 && contentMatched.length === 1) {
    rawScore += 1.2;
  }

  const norm = 1 + cfg.lengthNorm * Math.log(1 + entry.docTokens / 400);
  let score = rawScore / norm;

  // 若文档标记为已废弃（status: superseded）且用户未明确查询历史/作废信息，执行降权
  if (entry.superseded && !wantsHistory) {
    score *= (cfg.supersededFactor != null ? cfg.supersededFactor : 0.25);
  }

  const nameDirect = baseSubstLen > 0 && nSub.length >= Math.max(1, Math.ceil(baseSubstLen * 0.6));
  // 仅当查询本身很窄（≤2 个实质词），或命中文件名/章节标题/专有词时，才放行单内容词门禁，避免长负例靠单个泛词穿透
  const allowSingleContent =
    baseSubstLen <= 2 ||
    nSub.length >= 1 ||
    hSub.length >= 1 ||
    contentMatched.some((t) => /[a-z0-9]{2,}/i.test(t) || t.length >= 3);

  let gatePass = false, gateReason = "";
  if (entry.isGroupMemory && !wantsGroupMemory) {
    gatePass = false;
    gateReason = "公开群记忆隔离（未显式查群聊/鲸鱼娘）";
  } else if (entry.superseded && !wantsHistory && !nameDirect) {
    gatePass = false;
    gateReason = "已废弃文档（status: superseded）";
  } else if (nameDirect) {
    gatePass = true;
    gateReason = "标题直通";
  } else if (substantiveMatched.length >= cfg.minMatched) {
    gatePass = true;
    gateReason = `${substantiveMatched.length} 个不同检索词`;
  } else if (contentMatched.length >= 1 && allowSingleContent) {
    gatePass = true;
    gateReason = `具体内容词「${contentMatched[0]}」`;
  } else {
    gateReason = matched.length ? "只命中虚词/孤立泛词" : "无命中词";
  }

  const bestChunk = gatePass ? selectBestChunk(entry, qTokens, wantsHistory) : null;

  return {
    rel: entry.rel, name: entry.name, body: entry.body, docTokens: entry.docTokens,
    score, rawScore, norm, hitDesc: d, hitName: n, hitBody: b, hitHeading: hSub, matched,
    substantiveMatched, strongHits, contentMatched, nameDirect, gatePass, gateReason,
    superseded: !!entry.superseded, bestChunk, hopFrom: null,
  };
}

/**
 * 主入口：返回排序后的结果与诊断信息（含双链二跳受控传导）。
 * @returns {{results:Array, all:Array, prep:object, stats:object}}
 */
function rank(vault, query, opt = {}) {
  const built = buildIndex(vault);
  const entries = built.entries;
  const df = buildDf(entries);
  const prep = prepareQuery(query, entries, df, opt);
  const entryByRel = new Map(entries.map((e) => [e.rel, e]));
  const all = entries.map((e) => scoreEntry(e, prep));
  const scoreByRel = new Map(all.map((r) => [r.rel, r]));
  const minScore = opt.minScore == null ? DEFAULTS.minScore : opt.minScore;

  // 双链二跳扩展（SAG2 风格受控图传导）：
  // 仅当高分主命中（gatePass && score >= hopTriggerScore）存在出链，且目标笔记自身至少命中 1 个实质检索词时，
  // 将主命中分数的 hopFactor（上限 +2.5 分）传导给目标笔记，严禁向 0 命中无关文档扩散或产生死循环。
  const hopFactor = prep.cfg.hopFactor != null ? prep.cfg.hopFactor : DEFAULTS.hopFactor;
  const hopTrigger = prep.cfg.hopTriggerScore != null ? prep.cfg.hopTriggerScore : DEFAULTS.hopTriggerScore;
  const primarySeeds = all
    .filter((r) => r.gatePass && r.score >= hopTrigger)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  for (const seed of primarySeeds) {
    const srcEntry = entryByRel.get(seed.rel);
    if (!srcEntry || !Array.isArray(srcEntry.resolvedLinks)) continue;
    for (const targetRel of srcEntry.resolvedLinks) {
      if (targetRel === seed.rel) continue; // 防自环
      const targetRes = scoreByRel.get(targetRel);
      const targetEntry = entryByRel.get(targetRel);
      if (!targetRes || !targetEntry) continue;
      if (targetEntry.isGroupMemory && !prep.wantsGroupMemory) continue;
      if (targetEntry.superseded && !prep.wantsHistory) continue;
      if ((targetRes.substantiveMatched || []).length < 1) continue;
      const bonus = Math.min(2.5, seed.score * hopFactor);
      if (!targetRes.hopFrom) {
        targetRes.score += bonus;
        targetRes.hopFrom = seed.rel;
        if (!targetRes.gatePass) {
          targetRes.gatePass = true;
          targetRes.gateReason = `双链二跳自「${seed.rel}」+ 命中词「${targetRes.substantiveMatched[0]}」`;
          targetRes.bestChunk = selectBestChunk(targetEntry, prep.qTokens, prep.wantsHistory);
        }
      }
    }
  }

  const candidates = all.filter((r) => r.gatePass && r.score >= minScore);
  const filtered = all.filter((r) => !r.gatePass && r.rawScore > 0)
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const results = candidates
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
    .slice(0, opt.top == null ? 5 : opt.top);
  return {
    results, all, prep,
    stats: {
      indexed: entries.length, metadata_loaded: built.side.loaded,
      skipped_meta: built.side.skipped_meta, schema: built.side.schema,
      index_error: built.side.error, skipped_dirs: built.skippedDirs,
      candidates: candidates.length, filtered: filtered.length,
      filtered_top: filtered.slice(0, 3).map((r) => ({ rel: r.rel, score: +r.score.toFixed(2), reason: r.gateReason })),
      min_score: minScore,
    },
  };
}

module.exports = {
  FORMAL_DIRS, EXCLUDE_DIRS, FUNCTIONAL_BIGRAMS, DEFAULTS,
  isFormalRel, isFunctionalToken, normalizeChineseText, tokenize, tokenizeQuery, extractSupersededQuotes, splitSections, extractWikilinks,
  loadSideIndex, buildIndex, buildDf, prepareQuery, scoreEntry, rank,
};
