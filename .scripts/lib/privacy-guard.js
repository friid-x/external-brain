"use strict";

/**
 * privacy-guard.js —— 隐私防火墙（只读判定 + 脱敏 + 隔离落库）
 *
 * 四类固定类别（英文键，不得改名）：
 *   residence        现居地具体定位
 *   identity         18 位身份证号（需过校验位，避免订单号误杀）
 *   psych_med        精神科诊断或精神科用药
 *   hospitalization  住院治疗记录
 *
 * 检测口径（保守，避免误伤正常叙述）：
 *   1. residence：只命中细化到门牌号 / 小区名 / 具体街道门牌的定位描述；
 *      粗到市、省一级（如「某市」「某省」）不算命中；单独的楼栋号需与门牌组合才截住。
 *   2. psych_med：只针对精神科诊断名称与精神科药物；普通感冒药、维生素、
 *      布洛芬/对乙酰氨基酚等非精神科用药不在词表内，不命中。
 *      日常状态自述（比方说自己注意力不集中）不拦截，避免把正常表达当成病历；
 *      药名与诊断/就诊语境仍然拦截。
 *   3. hospitalization：泛指的「住院」二字不算命中；必须与
 *      医院 / 病房 / 精神科 / 住院天数 / 出院诊断 等组合出现才命中。
 *
 * 本模块不读文件、不联网、不写库（除 quarantineIfNeeded 显式传入 db 外）；
 * 任何日志走调用方 stderr，本模块自身不 console。
 */

const CATEGORY_KEYS = Object.freeze(["residence", "identity", "psych_med", "hospitalization"]);

const CATEGORY_LABELS = Object.freeze({
  residence: "现居地具体定位（门牌号/小区名/具体街道）",
  identity: "18 位身份证号",
  psych_med: "精神科诊断或精神科用药",
  hospitalization: "住院治疗记录",
});

// 精神科药物词表（仅精神科；非精神科常用药刻意不收）。按长度降序拼接，避免短词先命中。
const PSYCH_MEDS = [
  "阿普唑仑", "艾司唑仑", "劳拉西泮", "奥沙西泮", "地西泮", "氯硝西泮", "硝西泮",
  "舍曲林", "氟西汀", "帕罗西汀", "西酞普兰", "艾司西酞普兰", "文拉法辛", "度洛西汀", "米氮平",
  "喹硫平", "奥氮平", "利培酮", "阿立哌唑", "齐拉西酮", "氯氮平", "氟哌啶醇", "舒必利",
  "丙戊酸钠", "丙戊酸镁", "碳酸锂", "托吡酯", "拉莫三嗪", "卡马西平",
  "哌甲酯", "托莫西汀", "安非他酮", "曲唑酮", "米安色林", "丁螺环酮",
  "佐匹克隆", "右佐匹克隆", "唑吡坦", "思诺思", "专注达", "择思达", "瑞波西汀", "伏硫西汀",
  "布南色林", "鲁拉西酮", "苯海索",
];

const PSYCH_MED_RE = new RegExp(
  PSYCH_MEDS.sort((a, b) => b.length - a.length).join("|"),
  "g"
);

/**
 * 规则表：每类一组正则。正则带 /g，使用前必须重置 lastIndex。
 * 口径注释见文件头。
 */
const RULES = [
  {
    category: "residence",
    regexes: [
      // 具体街道/路/巷/弄 + 门牌号或楼栋
      /[一-龥A-Za-z0-9]{2,12}(?:路|街|巷|弄|大道)\s*\d{1,5}\s*(?:号(?:楼|栋|幢|单元|室|房|层)?|栋|幢|单元|室|房)/g,
      // 小区 / 公寓 / 花园 / 苑 / 家园 / 新村 等居住小区名（「社区」单拎出去，见下一条）
      /[一-龥A-Za-z0-9]{2,12}(?:小区|花园|公寓|家园|新村|苑|邸|雅居|豪园|大厦)/g,
      // 「XX社区」必须带门牌或楼栋才算住址；否则「开源社区」「技术社区」会被当现居地拦掉
      /[一-龥A-Za-z0-9]{2,12}社区\s*\d{1,5}\s*(?:号|栋|幢|单元|室|房|楼)/g,
      // 楼栋必须配室/房才拦；只写「第 3 单元作业」不该算住址
      /\d{1,5}\s*(?:栋|幢|号楼|单元)\s*\d{1,4}\s*(?:室|房)/g,
      // 不写「室」字的房号也要拦：「3 单元 501」「6 栋 1201」是日常最常见的写法，
      // 上一条要求带「室/房」会把它们整段放过（实测漏过「[REDACTED] 3 单元 501」）。
      // 卡 3~4 位是为了放行「第 3 单元 10 个生词」「第 3 单元 5 道题」这类笔记用语。
      /\d{1,5}\s*(?:栋|幢|号楼|单元)\s*\d{3,4}(?!\d)/g,
    ],
  },
  {
    category: "identity",
    regexes: [
      // 18 位身份证：前 6 位地区码（首位非 0）+ 19/20 开头出生年 + 合法月日 + 3 位顺序码 + 校验位
      // 严格卡住月日范围，避免把订单号、快递单号、长编号误判成身份证
      /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    ],
  },
  {
    category: "psych_med",
    regexes: [
      // 精神科诊断 / 精神科就诊语境
      // 日常状态自述（注意力不集中、情绪起伏等）不在此拦截；
      // 仍严拦具体药名（见 PSYCH_MEDS）与就诊、诊断语境。
      /抑郁症|抑郁障碍|抑郁发作|焦虑症|焦虑障碍|惊恐障碍|双相(?:情感)?障碍|躁狂发作|躁郁症|强迫症|精神分裂症?|精神科(?:诊断|用药|门诊|医生|病房)/gi,
      // 口语化用药语境：用户不写药名也能拦住（「最近在吃抗焦虑的药」「医生说加量」）
      /(?:抗焦虑|抗抑郁|抗精神病|精神类|情绪稳定剂)[^\n。；;]{0,8}(?:药|片|胶囊|加量|减量|停药|换药|在吃|吃了)/g,
      // 精神科/心理科的就诊语境（「去市三医院精神科复诊」不一定是住院，但属精神科就诊）
      /[^\n。；;]{0,10}(?:精神科|心理科)[^\n。；;]{0,10}(?:复诊|就诊|挂号|开药|调药|门诊|随访)/g,
      PSYCH_MED_RE,
    ],
  },
  {
    category: "hospitalization",
    regexes: [
      // 医疗机构/病房 与 住院/入院/出院/手术/陪护/治疗 组合
      /[^\n。；;]{0,10}(?:医院|病房|精神科|心理科)[^\n。；;]{0,12}(?:住院|入院|住了?院|出院|手术|陪护|治疗)/g,
      // 住院天数
      /[^\n。；;]{0,6}(?:住院|入院|住了?院|出院)[^\n。；;]{0,8}\d+\s*(?:天|晚|周|日)/g,
      // 出院诊断
      /出院诊断[^\n。；;]{0,20}/g,
      // 在院天数
      /在院\s*\d+\s*(?:天|晚|周)/g,
    ],
  },
];

const RULE_BY_CATEGORY = new Map(RULES.map((rule) => [rule.category, rule]));

function resetRegex(regex) {
  regex.lastIndex = 0;
  return regex;
}

/**
 * 18 位身份证校验位（GB 11643-1999）。
 * 只靠正则拦长数字会把订单号、快递单号一起误杀；校验位不过的一律不算命中。
 */
function idChecksumOk(id) {
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const C = "10X98765432";
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(id[i]) * W[i];
  return C[sum % 11] === String(id[17]).toUpperCase();
}

/** 收集某类别在文本中命中的片段（去重，保持出现顺序）。 */
function matchesForCategory(text, category) {
  const rule = RULE_BY_CATEGORY.get(category);
  if (!rule) return [];
  const hits = [];
  const seen = new Set();
  for (const regex of rule.regexes) {
    resetRegex(regex);
    let m;
    while ((m = regex.exec(text)) !== null) {
      // 按「位置 + 长度」去重，不按文字去重：
      // 同一段话里写了两次同一个身份证号/药名/地址时，按文字去重会漏掉第二次，
      // maskText 复用本函数，漏掉的那个位置就会明文留在隔离表里。
      const frag = m[0];
      if (category === "identity" && !idChecksumOk(frag)) {
        if (regex.lastIndex === m.index) regex.lastIndex += 1;
        continue;
      }
      const spanKey = `${m.index}:${frag.length}`;
      if (frag && !seen.has(spanKey)) {
        seen.add(spanKey);
        hits.push({ index: m.index, length: frag.length, text: frag });
      }
      if (regex.lastIndex === m.index) regex.lastIndex += 1; // 防零宽死循环
    }
  }
  return hits;
}

/**
 * 判定文本是否命中隐私红线。
 * @param {string} text
 * @returns {{blocked: boolean, categories: string[]}}
 *   categories 固定按 residence / psych_med / hospitalization 顺序排列。
 */
function checkPrivacy(text) {
  const input = text == null ? "" : String(text);
  const categories = [];
  for (const key of CATEGORY_KEYS) {
    if (matchesForCategory(input, key).length > 0) categories.push(key);
  }
  return { blocked: categories.length > 0, categories };
}

/** 收集全文所有命中片段（跨类别），按位置排序、去重叠。 */
function collectSpans(text) {
  const spans = [];
  for (const key of CATEGORY_KEYS) {
    for (const hit of matchesForCategory(text, key)) spans.push(hit);
  }
  spans.sort((a, b) => a.index - b.index || b.length - a.length);
  const kept = [];
  for (const span of spans) {
    const last = kept[kept.length - 1];
    if (last && span.index < last.index + last.length) continue; // 重叠保留先出现者
    kept.push(span);
  }
  return kept;
}

/**
 * 脱敏：把敏感片段替换为 [REDACTED]，相邻命中合并为一处占位符。
 * @param {string} text
 * @returns {string}
 */
function maskText(text) {
  const input = text == null ? "" : String(text);
  if (!input) return "";
  const spans = collectSpans(input);
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += input.slice(cursor, span.index) + "[REDACTED]";
    cursor = span.index + span.length;
  }
  out += input.slice(cursor);
  return out.replace(/\[REDACTED\](?:\s*\[REDACTED\])+/g, "[REDACTED]");
}

/** 脱敏摘要落库前截断，避免隔离表预览过长。 */
function clipPreview(text, maxChars = 200) {
  const flat = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : flat.slice(0, Math.max(0, maxChars - 1)) + "…";
}

/**
 * 命中时写入 privacy_quarantine 并记 audit_log；未命中不落任何记录。
 * 幂等：origin_uid 唯一，重复提交走 ON CONFLICT 更新，不抛 UNIQUE 错。
 *
 * @param {object} db 已打开的 brain-db 连接（调用方负责关闭）
 * @param {string} originUid 来源唯一标识（对应 sources.source_uid 口径）
 * @param {string} text 待判定原文
 * @returns {{blocked: boolean, categories: string[], quarantine_id: number|null}}
 */
function quarantineIfNeeded(db, originUid, text) {
  const uid = String(originUid == null ? "" : originUid).trim();
  if (!uid) throw new Error("quarantineIfNeeded: originUid 不能为空");
  if (!db) throw new Error("quarantineIfNeeded: db 不能为空");

  const check = checkPrivacy(text);
  if (!check.blocked) {
    return { blocked: false, categories: [], quarantine_id: null };
  }

  const hitCategories = check.categories.join(",");
  const maskedPreview = clipPreview(maskText(text));

  db.prepare(
    "INSERT INTO privacy_quarantine (origin_uid, hit_categories, masked_preview, status) " +
      "VALUES (?, ?, ?, 'blocked') " +
      "ON CONFLICT(origin_uid) DO UPDATE SET " +
      "hit_categories = excluded.hit_categories, " +
      "masked_preview = excluded.masked_preview, " +
      "status = 'blocked'"
  ).run(uid, hitCategories, maskedPreview);

  const row = db
    .prepare("SELECT id FROM privacy_quarantine WHERE origin_uid = ?")
    .get(uid);
  const quarantineId = row ? Number(row.id) : null;

  db.prepare("INSERT INTO audit_log (actor, action, target, detail) VALUES (?, ?, ?, ?)").run(
    "privacy-guard",
    "quarantine",
    uid,
    `blocked:${check.categories.join(",")}`
  );

  return { blocked: true, categories: check.categories, quarantine_id: quarantineId };
}

module.exports = {
  CATEGORY_KEYS,
  CATEGORY_LABELS,
  RULES,
  checkPrivacy,
  maskText,
  quarantineIfNeeded,
};
