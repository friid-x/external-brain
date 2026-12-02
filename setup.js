#!/usr/bin/env node
"use strict";

/**
 * setup.js —— 外置大脑一键安装器
 *
 * 用法：
 *   node setup.js                       正式安装（幂等，重复跑不会坏）
 *   node setup.js --check               只体检，不动任何文件
 *   node setup.js --json                机器可读输出，给 AI 解析用
 *   node setup.js --write-mcp           顺手把 MCP 配置写进本机客户端（会先备份）
 *   node setup.js --profile me.json     写入用户画像后重新生成入口
 *
 * 设计原则：
 *   1. 零第三方依赖，只用 Node 自带模块
 *   2. 单步失败不中断全局，最后统一汇报
 *   3. 每一句输出都说人话，不甩堆栈给用户
 */

// node:sqlite 在 22.x 会打一条 experimental 警告，普通用户看见会以为装坏了，这里吞掉
const rawEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const text = typeof warning === "string" ? warning : (warning && warning.message) || "";
  if (/SQLite is an experimental feature/i.test(text)) return;
  return rawEmitWarning.call(process, warning, ...rest);
};

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = __dirname;
const ARGV = process.argv.slice(2);
const FLAGS = new Set(ARGV.filter((a) => a.startsWith("--")));
const CHECK_ONLY = FLAGS.has("--check");
const WRITE_MCP = FLAGS.has("--write-mcp");
const AS_JSON = FLAGS.has("--json");

// 不靠版本号猜：直接试能否加载 node:sqlite 并建一张 FTS5 表（见 checkNode）。
// 参考：node:sqlite 于 v22.5.0 引入，v22.13.0 / v23.4.0 起不再需要命令行参数。
const NODE_HINT = "22.13";

const report = { ok: [], warn: [], fail: [] };
const ok = (msg, detail) => report.ok.push({ msg, detail });
const warn = (msg, detail) => report.warn.push({ msg, detail });
const fail = (msg, detail) => report.fail.push({ msg, detail });
const say = (line) => {
  if (!AS_JSON) process.stdout.write(line + "\n");
};

function argValue(flag) {
  const i = ARGV.indexOf(flag);
  return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : null;
}

/* ---------------------------------------------------------------- 1. 体检 */

function checkNode() {
  const raw = process.versions.node;

  // 不用版本号判断，直接试：能加载模块 + 能建 FTS5 虚表 + 能查出中文，才算真能用。
  // 这样既不误杀能跑的老版本，也能挡住缺 FTS5 的精简版运行时。
  let sqlite = null;
  try {
    sqlite = require("node:sqlite");
  } catch (err) {
    fail(
      `当前 Node.js ${raw} 读不到内置 SQLite`,
      `去 nodejs.org 装 Node.js ${NODE_HINT} 以上（建议直接装 LTS 版），装完重开终端再跑一次`
    );
    return false;
  }

  try {
    const probe = new sqlite.DatabaseSync(":memory:");
    probe.exec("CREATE VIRTUAL TABLE probe USING fts5(body)");
    probe.exec("INSERT INTO probe(body) VALUES('hello 中文 检索')");
    // 用英文词探针：FTS5 默认 unicode61 分词器会把连续中文当成一个整词，
    // 拿「中文」去 MATCH「中文检索」一定落空，那是分词问题不是模块问题。
    const hit = probe.prepare("SELECT count(*) AS c FROM probe WHERE probe MATCH 'hello'").get();
    probe.close();
    if (!hit || Number(hit.c) < 1) throw new Error("FTS5 建表成功但检索无结果");
  } catch (err) {
    fail(
      `内置 SQLite 缺少 FTS5 全文检索（${err && err.message ? err.message : String(err)}）`,
      "换官方安装版 Node.js 再试；部分精简版/嵌入式运行时不带 FTS5"
    );
    return false;
  }

  ok(`Node.js ${raw}（内置 SQLite + FTS5 可用）`);
  return true;
}

function checkSqlite() {
  let driver = null;
  try {
    const sqlite = require("node:sqlite");
    if (sqlite && typeof sqlite.DatabaseSync === "function") driver = "node:sqlite";
  } catch (err) {
    /* 继续尝试兜底 */
  }
  if (!driver) {
    try {
      require("better-sqlite3");
      driver = "better-sqlite3";
    } catch (err) {
      /* 都没有 */
    }
  }
  if (driver) {
    ok(`SQLite 驱动：${driver}（内置，无需安装）`);
    return driver;
  }
  fail("找不到 SQLite 驱动", `去 nodejs.org 装 Node.js ${NODE_HINT} 以上（建议装 LTS 版），装完重开终端再试一次`);
  return null;
}

function findBrainDb() {
  const candidates = [
    path.join(ROOT, ".scripts", "lib", "brain-db.js"),
    path.join(ROOT, "scripts", "lib", "brain-db.js"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/* ------------------------------------------------------------ 2. 建目录 */

const SKELETON = [
  "00-收件箱",
  "日记",
  "健康",
  "项目",
  "学习笔记",
  "卡",
  "_对话候选",
  "_模板",
  "_归档",
];

function ensureDirs() {
  let created = 0;
  for (const dir of SKELETON) {
    const full = path.join(ROOT, dir);
    if (!fs.existsSync(full)) {
      if (!CHECK_ONLY) fs.mkdirSync(full, { recursive: true });
      created += 1;
    }
  }
  if (created) ok(CHECK_ONLY ? `缺 ${created} 个文件夹（未创建）` : `建好 ${created} 个文件夹`);
  else ok("文件夹齐了");
}

/* ------------------------------------------------------------ 3. 起步规则 */

const STARTER_RULES = `# 我的外置大脑 · 规则

> 这份文件是给人改的。想让 AI 换个脾气、换个分类方式，改这里就行。
> 改完让 AI 重新读一遍，或跑 node .scripts/render-mirrors.js 刷新入口。

## 我是谁
（等 AI 问过你之后会写进数据库，这里不用手填）

## 归口
- 日记 → 日记/YYYY-MM-DD-标题.md，一天一个文件，标题 ≤ 12 字
- 健康 → 健康/YYYY-MM-DD-主题.md，同天多次输入合并
- 项目 → 项目/YYYY-MM-DD-主题.md，一个项目一个文件，必须写「30 分钟内能做完的下一步」
- 学习笔记 → 学习笔记/YYYY-MM-DD-主题.md，一个主题一个文件，用自己的话写
- 拿不准 → 放 日记/ 里，标「待归类」

## 说话规矩
- 大白话，不堆术语，不用「首先/其次/最后」这类套话
- 数字没给全就标「待补」，不要编
- 只整理我给的，不要替我编经历和感受
- 不确定就直说，不要迎合我

## 边界
- 不记录、不推断我住在哪、吃什么药、住过什么院
- 我的长期结论由我拍板，你只能提案

## 每次整理完
1. 说明这条进了哪个文件
2. 给一句话摘要
3. 发现异常（连续三天睡不够之类）提醒一句
`;

function ensureRules() {
  const target = path.join(ROOT, "_规则.md");
  if (fs.existsSync(target)) {
    ok("规则文件已存在，没动它");
    return;
  }
  if (!CHECK_ONLY) fs.writeFileSync(target, STARTER_RULES, "utf8");
  ok(CHECK_ONLY ? "缺 _规则.md（未生成）" : "生成起步规则 _规则.md");
}

/* -------------------------------------------------------------- 4. 建库 */

const PROFILE_DEFAULTS = {
  who_am_i: "未填写（第一次对话时告诉 AI 你是谁，它会写进来）",
  current_stage: "未填写",
  priorities: "未填写",
  decision_style: "依据（带日期）+ 2～3 个选项 + 各选项代价 + 我的倾向",
  boundaries: "想法与事实或边界冲突时，直率反驳并给依据，不迎合。",
};

const PROFILE_KEYS = Object.keys(PROFILE_DEFAULTS).concat("situation_card");

/** 读 JSON 文本：容忍记事本 / PowerShell 写入的 BOM 头，避免「不是合法 JSON」。 */
function readJsonText(file) {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

function readProfileFile() {
  const p = argValue("--profile");
  if (!p) return null;
  const full = path.isAbsolute(p) ? p : path.join(ROOT, p);
  if (!fs.existsSync(full)) {
    warn("找不到画像文件，跳过", full);
    return null;
  }
  try {
    const json = JSON.parse(readJsonText(full));
    const picked = {};
    for (const key of PROFILE_KEYS) {
      if (json[key] && String(json[key]).trim()) picked[key] = String(json[key]).trim();
    }
    return picked;
  } catch (err) {
    warn("画像文件不是合法 JSON，跳过", err && err.message ? err.message : String(err));
    return null;
  }
}

function upsertProfile(db, pairs) {
  const stmt = db.prepare(
    "INSERT INTO profile_core (key, content) VALUES (?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET content = excluded.content, " +
      "updated_at = datetime('now','localtime')"
  );
  let n = 0;
  for (const [key, value] of Object.entries(pairs)) {
    stmt.run(key, value);
    n += 1;
  }
  return n;
}

function initDatabase() {
  const brainDbPath = findBrainDb();
  if (!brainDbPath) {
    warn(
      "没找到 .scripts/lib/brain-db.js，跳过建库",
      "这一步只影响「AI 直接读写」功能；纯 Markdown 用法不受影响"
    );
    return false;
  }

  if (CHECK_ONLY) {
    ok("数据库组件就位（未实际建库）");
    return true;
  }

  try {
    const { openBrainDb, getDbPath, initSchema } = require(brainDbPath);
    const dbPath = getDbPath();
    const existed = fs.existsSync(dbPath);

    const db = openBrainDb();
    initSchema(db);

    // 只补空位，绝不覆盖已经写好的画像
    const current = new Map(
      db
        .prepare("SELECT key, content FROM profile_core")
        .all()
        .map((r) => [String(r.key), String(r.content || "").trim()])
    );
    const seeds = {};
    for (const [key, value] of Object.entries(PROFILE_DEFAULTS)) {
      if (!current.get(key)) seeds[key] = value;
    }
    if (Object.keys(seeds).length) upsertProfile(db, seeds);

    const fromFile = readProfileFile();
    if (fromFile) {
      const n = upsertProfile(db, fromFile);
      ok(`写入画像 ${n} 项`);
    }

    db.close();
    ok(existed ? "数据库已存在，只补了缺的项" : "建好数据库", dbPath);
    return true;
  } catch (err) {
    fail("建库失败", err && err.message ? err.message : String(err));
    return false;
  }
}

/* -------------------------------------------------- 5. 导入笔记 / 生成镜像 */

function runScript(relPath, label) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) {
    warn(`没有 ${relPath}，跳过${label}`);
    return false;
  }
  if (CHECK_ONLY) {
    ok(`${label}：脚本在（未执行）`);
    return true;
  }

  const res = spawnSync(process.execPath, ["--no-warnings", full], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180000,
  });

  const clean = (text) =>
    String(text || "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.includes("ExperimentalWarning") && !l.includes("trace-warnings"));

  const out = clean(`${res.stdout || ""}\n${res.stderr || ""}`);
  if (res.status === 0) {
    ok(`${label}完成`, out.slice(-1)[0]);
    return true;
  }
  fail(`${label}失败`, out.slice(-3).join(" | ") || `退出码 ${res.status}`);
  return false;
}

/* ------------------------------------------------------------ 6. MCP 配置 */

function mcpSnippet() {
  const entry = path.join(ROOT, ".scripts", "brain-mcp.js").replace(/\\/g, "/");
  // 用当前真实解释器路径：便携版 Node 不在 PATH 上，写 "node" 会启动失败
  return { mcpServers: { brain: { command: process.execPath, args: [entry] } } };
}

function candidateConfigs() {
  const home = os.homedir();
  const list = [
    path.join(home, ".workbuddy", "mcp.json"),
    path.join(home, ".claude", "claude_desktop_config.json"),
  ];
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    list.push(path.join(appdata, "Claude", "claude_desktop_config.json"));
  } else if (process.platform === "darwin") {
    list.push(
      path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    );
  }
  return list.filter((p) => fs.existsSync(p));
}

function timeStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

function writeMcp() {
  const snippet = mcpSnippet();
  const outFile = path.join(ROOT, "mcp-config.json");
  if (!CHECK_ONLY) fs.writeFileSync(outFile, JSON.stringify(snippet, null, 2), "utf8");
  ok(CHECK_ONLY ? "MCP 配置可生成" : "生成 MCP 配置片段", outFile);

  if (!WRITE_MCP) return;

  const targets = candidateConfigs();
  if (!targets.length) {
    warn("没找到已安装的 AI 客户端配置，需要手动粘贴", "把 mcp-config.json 的内容贴进客户端设置");
    return;
  }

  for (const target of targets) {
    try {
      const raw = readJsonText(target);
      const json = raw.trim() ? JSON.parse(raw) : {};
      json.mcpServers = json.mcpServers || {};

      // 记下原来那条：如果它指向别处（比如用户有两个库、或手动改过参数），
      // 覆盖是必须的（否则连的还是旧的），但不能一声不吭地顶掉。
      const prev = json.mcpServers.brain;
      const prevEntry = prev && Array.isArray(prev.args) ? prev.args[0] : null;
      const nextEntry = snippet.mcpServers.brain.args[0];

      json.mcpServers.brain = snippet.mcpServers.brain;

      // 备份名带时间戳：重跑安装不再覆盖上一份备份（固定名会把上一次的冲掉）
      const backupPath = `${target}.bak-setup-${timeStamp()}`;
      fs.copyFileSync(target, backupPath);
      fs.writeFileSync(target, JSON.stringify(json, null, 2), "utf8");

      if (prevEntry && prevEntry !== nextEntry) {
        warn(
          `替换了 ${path.basename(target)} 里原有的 brain 配置`,
          `原来指向 ${prevEntry}；旧文件已存为 ${path.basename(backupPath)}`
        );
      }
      ok(`已写入 ${path.basename(target)}`, target);
      warn(
        "配置写好了，但客户端还不会用它",
        "去客户端的「自定义连接器 / MCP 设置」里找到 brain，点「信任」，再把客户端完全退出重开。" +
          "跳过这一步，AI 调用工具会报 Not found —— 那不是装坏了。"
      );
    } catch (err) {
      warn(`写不进 ${target}`, err && err.message ? err.message : String(err));
    }
  }
}

/* ---------------------------------------------------------------- 主流程 */

function main() {
  say("");
  say("  外置大脑 · 安装器");
  say("  " + "─".repeat(34));
  say("");

  const nodeOk = checkNode();
  const driver = checkSqlite();

  ensureDirs();
  ensureRules();

  if (nodeOk && driver) {
    initDatabase();
    runScript(path.join(".scripts", "brain-sync.js"), "导入现有笔记");
    runScript(path.join(".scripts", "render-mirrors.js"), "生成 AI 入口");
  }

  writeMcp();

  say("");
  for (const item of report.ok) say(`  [完成] ${item.msg}${item.detail ? "  → " + item.detail : ""}`);
  for (const item of report.warn) say(`  [注意] ${item.msg}${item.detail ? "  → " + item.detail : ""}`);
  for (const item of report.fail) say(`  [失败] ${item.msg}${item.detail ? "  → " + item.detail : ""}`);

  say("");
  if (CHECK_ONLY) {
    say(
      report.fail.length
        ? "  体检没过，看上面 [失败] 那几行。"
        : "  体检通过。正式装：node setup.js --write-mcp"
    );
  } else if (report.fail.length === 0) {
    const autoWrote = report.ok.some((item) => /^已写入/.test(item.msg));
    if (autoWrote) {
      say("  装好了。还差最后一步，不做会连不上：");
      say("  打开客户端 → 自定义连接器 / MCP 设置 → 找到 brain → 点「信任」");
      say("  → 再把客户端完全退出重开（不是关窗口，是退出程序）。");
    } else {
      say("  装好了。下一步：把 mcp-config.json 的内容贴进你的 AI 客户端，完全退出再打开。");
    }
    say("  然后对它说一句：「读一下我的近况」。");
  } else {
    say("  有步骤没成，但主体已经能用。把上面 [失败] 那行原文发给帮你装的人。");
  }
  say("");

  if (AS_JSON) {
    process.stdout.write(
      JSON.stringify({ root: ROOT, checkOnly: CHECK_ONLY, ...report }, null, 2) + "\n"
    );
  }

  process.exitCode = report.fail.length ? 1 : 0;
}

main();
