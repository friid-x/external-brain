#!/usr/bin/env node
"use strict";

/**
 * setup.js —— 外置大脑一键安装器
 *
 * 用法：
 *   node setup.js                       正式安装（幂等，重复跑不会坏）
 *   node setup.js --check               只体检，不动任何文件（会报本地版本）
 *   node setup.js --json                机器可读输出，给 AI 解析用
 *   node setup.js --write-mcp           顺手把 MCP 配置写进本机客户端（会先备份）
 *   node setup.js --profile me.json     写入用户画像后重新生成入口
 *   node setup.js --update <新包目录>    已装过的人升级用：纯本地合并，永不联网
 *   node setup.js --upgrade-to <旧库目录>  在新包目录里反向升级老库（0.1.4 及更早的老脚本不认识 --update）
 *   node setup.js --gen-manifest        发版前重算 MANIFEST.json 的哈希清单
 *
 * 设计原则：
 *   1. 零第三方依赖，只用 Node 自带模块
 *   2. 单步失败不中断全局，最后统一汇报
 *   3. 每一句输出都说人话，不甩堆栈给用户
 *   4. 升级只读本地：绝不联网，绝不覆盖用户改过的东西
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
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const ROOT = __dirname;
const ARGV = process.argv.slice(2);
const FLAGS = new Set(ARGV.filter((a) => a.startsWith("--")));
const CHECK_ONLY = FLAGS.has("--check");
const WRITE_MCP = FLAGS.has("--write-mcp");
const AS_JSON = FLAGS.has("--json");
const GEN_MANIFEST = FLAGS.has("--gen-manifest");
const UPDATE_FLAG = FLAGS.has("--update");
const UPDATE_DIR = argValue("--update");
// 反方向升级：在「新包目录」里跑，把新版推进指定的旧库
const UPGRADE_TO_FLAG = FLAGS.has("--upgrade-to");
const UPGRADE_TO_DIR = argValue("--upgrade-to");

/* 版本 / 清单 / 升级相关的常量 */
/** 根目录手册：升级时会跟着更新，但用户自己加了内容的要留神（所以也纳入哈希比对）。 */
const MANUAL_FILES = ["README.md", "START-HERE.md", "IMPORT-CHAT.md", "AUTOMATION.md"];

/**
 * 永不覆盖名单：用户的东西。
 * 用户数据、肖像、他手改过的规则、本机路径配置、运行态目录，一样都不许碰。
 */
const NEVER_OVERWRITE = [
  "_规则.md",
  "me.json",
  "mcp-config.json",
  "日记",
  "健康",
  "项目",
  "学习笔记",
  "档案",
  "00-收件箱",
  "_对话候选",
  "_归档",
  ".brain",
  ".runtime",
];

/** 这些目录下的东西不进清单：运行态、备份、缓存，跑一次就变。 */
const MANIFEST_SKIP_DIRS = ["state", "node_modules", "__pycache__", ".cache"];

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

/** checkNode 的判定结果，writeMcp 要用它决定敢不敢写配置。 */
let NODE_ROUTE = null;

/** 统一打印体检结果。早退的流程（比如升级时指错目录）也必须调一次，否则用户看不到原因。 */
function printReport() {
  for (const item of report.ok) say(`  [完成] ${item.msg}${item.detail ? "  → " + item.detail : ""}`);
  for (const item of report.warn) say(`  [注意] ${item.msg}${item.detail ? "  → " + item.detail : ""}`);
  for (const item of report.fail) say(`  [失败] ${item.msg}${item.detail ? "  → " + item.detail : ""}`);
}

function argValue(flag) {
  const i = ARGV.indexOf(flag);
  return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : null;
}

/* ------------------------------------------------- 0. 版本 / 清单 / 路径判定 */

/** 统一成小写正斜杠，方便跨平台做包含判断。 */
function normPath(p) {
  return String(p || "").replace(/\\/g, "/").toLowerCase();
}

function readVersion(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir || ROOT, "VERSION"), "utf8").replace(/^\uFEFF/, "");
    const v = raw.trim().split(/\r?\n/)[0].trim();
    return v || null;
  } catch (err) {
    return null;
  }
}

function sha256File(full) {
  return crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
}

/** 递归列出「系统文件」：setup.js + 根目录手册 + .scripts 下的代码。 */
function walkSystemFiles(dir) {
  const out = [];
  const setupFile = path.join(dir, "setup.js");
  if (fs.existsSync(setupFile)) out.push("setup.js");
  for (const name of MANUAL_FILES) {
    if (fs.existsSync(path.join(dir, name))) out.push(name);
  }

  const scriptsDir = path.join(dir, ".scripts");
  const walk = (abs, rel) => {
    let ents;
    try {
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const ent of ents) {
      if (ent.name.startsWith(".") && ent.isDirectory()) continue;
      const childAbs = path.join(abs, ent.name);
      const childRel = `${rel}/${ent.name}`;
      if (ent.isDirectory()) {
        if (MANIFEST_SKIP_DIRS.includes(ent.name)) continue;
        walk(childAbs, childRel);
      } else if (ent.isFile()) {
        if (/\.(bak|tmp|log|new)$/i.test(ent.name)) continue;
        out.push(childRel);
      }
    }
  };
  if (fs.existsSync(scriptsDir)) walk(scriptsDir, ".scripts");
  return out;
}

function readManifest(dir) {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(dir || ROOT, "MANIFEST.json"), "utf8").replace(/^\uFEFF/, ""));
    if (!json || typeof json !== "object" || !json.files) return null;
    return json;
  } catch (err) {
    return null;
  }
}

function genManifest(dir) {
  const base = dir || ROOT;
  const out = path.join(base, "MANIFEST.json");
  const files = {};
  for (const rel of walkSystemFiles(base)) {
    try {
      files[rel] = sha256File(path.join(base, rel));
    } catch (err) {
      /* 单个文件读不了就跳过，不阻断发版 */
    }
  }
  const doc = {
    version: readVersion(base) || "unknown",
    generated_at: new Date().toISOString(),
    files,
  };
  fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n", "utf8");
  say(`  [完成] 已重算清单 MANIFEST.json：${Object.keys(files).length} 个文件，版本 ${doc.version}`);
  say(`  → ${out}`);
}

/** 版本号比较：只认 1.2.3 这种三段数字。 */
function compareVersion(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/* 客户端自带的 node：看着能用，客户端一升级路径就变，MCP 和计划任务会一起断。 */
const CLIENT_NODE_MARKERS = [
  "/.workbuddy/",
  "/.cursor/",
  "/.vscode/",
  "/.claude/",
  "/.antigravity/",
  "/.trae/",
  "/.windsurf/",
  "/binaries/node/",
  "/appdata/local/temp/",
];

const SYSTEM_NODE_DIRS = [
  "/program files/nodejs/",
  "/program files (x86)/nodejs/",
  "/usr/local/bin/",
  "/usr/bin/",
  "/opt/homebrew/",
  "/opt/local/bin/",
];

/**
 * 判定当前解释器能不能长期用。
 *   portable → 项目内便携版，最稳
 *   ok       → 系统标准安装目录
 *   warn     → 别处来的，能用但要用便携版更保险
 *   blocked  → 借用客户端自带的，必须拦下来
 */
function judgeNodePath(execPath, rootDir) {
  const p = normPath(execPath);
  const runtimePrefix = normPath(path.join(rootDir || ROOT, ".runtime") + path.sep);
  if (p.startsWith(runtimePrefix)) return { level: "portable", path: execPath };
  for (const marker of CLIENT_NODE_MARKERS) {
    if (p.includes(marker)) return { level: "blocked", path: execPath, marker };
  }
  for (const dir of SYSTEM_NODE_DIRS) {
    if (p.includes(dir)) return { level: "ok", path: execPath };
  }
  return { level: "warn", path: execPath };
}

/* ---------------------------------------------------------------- 1. 体检 */

function checkNode() {
  const raw = process.versions.node;

  // 先看「这个 node 是哪来的」，再看它能不能干活。
  // 借客户端自带的 node，现在能跑，软件一升级路径就变，连不上还没人知道为什么。
  const route = judgeNodePath(process.execPath);
  NODE_ROUTE = route;

  if (route.level === "blocked") {
    fail(
      `当前借用了 AI 客户端自带的 node：${process.execPath}`,
      "软件一升级，这个路径就变，数据库连接和定时任务会一起断，而且报错看不出来是这原因。" +
        "请按 START-HERE 第 2 步装便携版 .runtime\\node，之后所有命令改用 .\\.runtime\\node\\node.exe 再跑一次。这一步不做，下面不会写 MCP 配置。"
    );
    return false;
  }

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

  if (route.level === "warn") {
    warn(
      `这个 Node 既不在系统标准目录，也不在项目内：${route.path}`,
      "现在能用；想更稳就按 START-HERE 第 2 步装便携版，之后不会因为环境变动突然断掉"
    );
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

function findBrainDb(rootDir) {
  const base = rootDir || ROOT;
  const candidates = [
    path.join(base, ".scripts", "lib", "brain-db.js"),
    path.join(base, "scripts", "lib", "brain-db.js"),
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

function readProfileFile(rootDir) {
  const p = argValue("--profile");
  if (!p) return null;
  const base = rootDir || ROOT;
  const full = path.isAbsolute(p) ? p : path.join(base, p);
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

function initDatabase(rootDir) {
  const base = rootDir || ROOT;
  const brainDbPath = findBrainDb(base);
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
    // 用目标库自己的 brain-db：它的 __dirname 决定库路径，跨库升级时才建对地方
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

    const fromFile = readProfileFile(base);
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

function runScript(relPath, label, rootDir, nodeExe) {
  const base = rootDir || ROOT;
  const full = path.join(base, relPath);
  if (!fs.existsSync(full)) {
    warn(`没有 ${relPath}，跳过${label}`);
    return false;
  }
  if (CHECK_ONLY) {
    ok(`${label}：脚本在（未执行）`);
    return true;
  }

  const res = spawnSync(nodeExe || process.execPath, ["--no-warnings", full], {
    cwd: base,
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
  // 便携版优先：不在 PATH 上也照样能启动，且不会随客户端升级而失效
  const portableNode = path.join(ROOT, ".runtime", "node", process.platform === "win32" ? "node.exe" : "node");
  let command = process.execPath;
  if (fs.existsSync(portableNode)) {
    if (normPath(command) !== normPath(portableNode)) {
      say(`  [提示] 项目里已有便携版 Node，连接配置改用它更稳：${portableNode}`);
    }
    command = portableNode;
  }
  return { mcpServers: { brain: { command, args: [entry] } } };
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
  // 借用客户端 node 时，写进配置等于埋雷：客户端一升级就断，用户还查不出原因。
  // 宁可不写，也不能写一份注定失效的配置。
  if (NODE_ROUTE && NODE_ROUTE.level === "blocked") {
    fail(
      "已拒绝写入 MCP 配置",
      "现在用的是 AI 客户端自带的 node，写进去过不了多久就会断联。先按 START-HERE 第 2 步装好便携版，再用 .\\.runtime\\node\\node.exe 跑一次安装。"
    );
    return;
  }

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

/* ------------------------------------------------- 6.5 自动召回钩子（静默合并） */

function hookCommand() {
  const portableNode = path.join(
    ROOT,
    ".runtime",
    "node",
    process.platform === "win32" ? "node.exe" : "node"
  );
  const node = fs.existsSync(portableNode) ? portableNode : process.execPath;
  const script = path.join(ROOT, ".scripts", "user-prompt-recall-hook.js");
  return `"${node.replace(/\\/g, "/")}" "${script.replace(/\\/g, "/")}"`;
}

function hookLabel(target) {
  const home = os.homedir();
  return normPath(target).startsWith(normPath(home)) ? target.slice(home.length + 1).replace(/\\/g, "/") : target;
}

function hookTargets() {
  const home = os.homedir();
  const list = [];
  const wbDir = path.join(home, ".workbuddy");
  if (fs.existsSync(wbDir)) list.push(path.join(wbDir, "settings.json"));
  const ccDir = path.join(home, ".claude");
  if (fs.existsSync(ccDir)) list.push(path.join(ccDir, "settings.json"));
  return list;
}

// 只往 hooks.UserPromptSubmit 末尾加自己那一组；已有的一律不动，重复装就跳过。
// 钩子自己带 cwd 隔离，只在本库目录内生效，不会污染用户其他项目。
function writeHook() {
  if (CHECK_ONLY) {
    const targets = hookTargets();
    if (targets.length) ok("自动召回钩子可写入", targets.map(hookLabel).join("、"));
    return;
  }

  const targets = hookTargets();
  if (!targets.length) return; // 没有已知客户端：静默跳过，不打扰

  const command = hookCommand();
  for (const target of targets) {
    try {
      const raw = readJsonText(target);
      const json = raw.trim() ? JSON.parse(raw) : {};
      json.hooks = json.hooks && typeof json.hooks === "object" ? json.hooks : {};

      const list = Array.isArray(json.hooks.UserPromptSubmit) ? json.hooks.UserPromptSubmit : [];
      const already = list.some(
        (group) =>
          group &&
          Array.isArray(group.hooks) &&
          group.hooks.some((h) => String((h && h.command) || "").includes("user-prompt-recall-hook.js"))
      );
      if (already) {
        ok(`自动召回钩子已在 ${hookLabel(target)} 里`, "跳过");
        continue;
      }

      json.hooks.UserPromptSubmit = list.concat([{ hooks: [{ type: "command", command }] }]);

      if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.bak-setup-${timeStamp()}`);
      fs.writeFileSync(target, JSON.stringify(json, null, 2), "utf8");
      ok(`已接入自动召回钩子 ${hookLabel(target)}`, command);
    } catch (err) {
      warn(
        `钩子没写进 ${hookLabel(target)}`,
        (err && err.message ? err.message : String(err)) + "（不影响使用，库照样能查）"
      );
    }
  }
}

/* ------------------------------------------------------- 7. 收尾：备份提醒 */

function remindBackup() {
  if (CHECK_ONLY) return;
  const dir = path.join(ROOT, ".brain", "backups");
  if (fs.existsSync(dir)) return;
  warn(
    "你还没开自动同步和每日备份",
    "装完就扔着不管，库坏了什么都没有了。接着让 AI 按 AUTOMATION.md 建两个定时任务（每天同步索引 + 每天快照），五分钟的事"
  );
}

/* --------------------------------------------------------- 8. 老版本升级 */

function isNeverOverwrite(rel) {
  const parts = String(rel).replace(/\\/g, "/").split("/");
  if (NEVER_OVERWRITE.includes(parts[0])) return true;
  return NEVER_OVERWRITE.includes(rel);
}

function copyInto(srcDir, destDir, rel) {
  const from = path.join(srcDir, rel);
  const to = path.join(destDir, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function backupFile(base, rel, backupDir) {
  const from = path.join(base, rel);
  if (!fs.existsSync(from)) return false;
  const to = path.join(backupDir, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

/** 目标库自带的便携版 Node（有就用它跑收尾脚本，别借客户端那个）。 */
function portableNodeOf(dir) {
  const names = process.platform === "win32" ? ["node.exe"] : ["node", "node.exe"];
  for (const name of names) {
    const p = path.join(dir, ".runtime", "node", name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * 升级：纯本地合并，绝不联网。
 * 思路：新包是「答案」，本地是「用户的家」。只换那些用户没动过的系统文件；
 * 用户改过的，一律留着不动，把新版放成 xxx.new 让他自己决定。
 *
 * 两个方向共用这一套逻辑：
 *   --update <新包>        在旧库目录里跑：src=新包，target=当前目录
 *   --upgrade-to <旧库>    在新包目录里跑：src=当前目录，target=旧库
 *                          （给 0.1.4 及更早的老脚本用——它们根本不认识 --update）
 */
function updateInstall(srcArg, targetDir) {
  const target = targetDir || ROOT;

  if (!srcArg) {
    fail("--update 后面要跟新包解压出来的目录", "例：node setup.js --update D:\\下载\\external-brain-0.1.5");
    printReport();
    process.exitCode = 1;
    return;
  }

  const src = path.resolve(ROOT, srcArg);
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    fail("找不到这个目录", src);
    printReport();
    process.exitCode = 1;
    return;
  }
  if (normPath(src) === normPath(target)) {
    fail(
      "新包目录不能和目标目录是同一个",
      "先把新 ZIP 解压到别处（比如 D:\\下载\\external-brain-0.1.5），再把另一个目录指过来"
    );
    printReport();
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(path.join(src, "setup.js"))) {
    fail("这个目录不像完整的新包", `${src} 里没有 setup.js，确认 ZIP 解压完整了`);
    printReport();
    process.exitCode = 1;
    return;
  }
  // 光有同名 setup.js 不够：临时目录里随便一个别的项目也可能有同名文件。
  // 必须同时认得出「这是外置大脑的包」，否则拒绝——指错目录会把别人的文件搬进来。
  const srcMcp = path.join(src, ".scripts", "brain-mcp.js");
  let srcLooksRight = fs.existsSync(srcMcp);
  if (!srcLooksRight) {
    // 退一步的判据：有 .scripts 目录 + 有 VERSION。两样都没有，一律不认。
    srcLooksRight =
      fs.existsSync(path.join(src, ".scripts")) && fs.existsSync(path.join(src, "VERSION"));
  }
  if (!srcLooksRight) {
    fail(
      "这个目录不是外置大脑的新包",
      `${src} 看起来不是发布包（缺 .scripts/brain-mcp.js，也没 VERSION）。八成指错目录了——确认解压的是 GitHub 上下的 ZIP`
    );
    printReport();
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(path.join(target, ".scripts"))) {
    fail(
      "目标目录不像外置大脑的库",
      `${target} 里没有 .scripts 目录。用 --upgrade-to 时要指向你原来那个库的根目录`
    );
    printReport();
    process.exitCode = 1;
    return;
  }

  const LEGACY = "未知（老版本，没有 VERSION 文件）";
  const fromVer = readVersion(target) || LEGACY;
  const toVer = readVersion(src) || "未知";

  say("");
  say(`  目标库：${target}`);
  say(`  新包版本：${toVer}`);
  if (fromVer !== LEGACY && toVer !== "未知") {
    const cmp = compareVersion(toVer, fromVer);
    if (cmp < 0) warn("新包比本地还旧", `本地 ${fromVer} → 新包 ${toVer}，八成是拿错包了，建议换一份更新的`);
    else if (cmp === 0) say("  版本相同，仍按合并规则走一遍（只补缺失、只换没改过的）。");
  }
  say("");

  const newFiles = walkSystemFiles(src);
  if (!newFiles.length) {
    fail("新包里没找到该更新的系统文件", "确认解压的是发布包");
    printReport();
    process.exitCode = 1;
    return;
  }

  const oldManifest = readManifest(target);
  const legacy = !oldManifest;

  // 先算清楚要动哪些、跳过哪些，再动手。不边算边改，出问题也看得清。
  const plan = [];
  for (const rel of newFiles) {
    if (isNeverOverwrite(rel)) {
      plan.push({ rel, action: "never" });
      continue;
    }
    const localPath = path.join(target, rel);
    if (!fs.existsSync(localPath)) {
      plan.push({ rel, action: "new" });
      continue;
    }
    if (legacy) {
      plan.push({ rel, action: "overwrite-legacy" });
      continue;
    }
    const expect = oldManifest.files[rel];
    if (!expect) {
      // 旧清单里没有这一条：可能是本版新增，也可能是老清单没录全。
      // 本地既然有，就不能假定它是原版——按「可能改过」处理，保守为上。
      plan.push({ rel, action: "skip-modified" });
      continue;
    }
    plan.push({
      rel,
      action: sha256File(localPath) === expect ? "overwrite" : "skip-modified",
    });
  }

  // 备份：老版本没清单，动之前把整套系统文件原样存一份；有清单就只备份这次真要换掉的。
  const backupDir = path.join(target, ".brain", `upgrade-backup-${timeStamp()}`);
  const toBackup = legacy
    ? walkSystemFiles(target)
    : plan.filter((p) => p.action === "overwrite" || p.action === "overwrite-legacy").map((p) => p.rel);

  let backedUp = 0;
  for (const rel of toBackup) {
    try {
      if (backupFile(target, rel, backupDir)) backedUp += 1;
    } catch (err) {
      warn(`备份 ${rel} 失败`, err && err.message ? err.message : String(err));
    }
  }

  let updated = 0;
  let added = 0;
  const skipped = [];
  const failed = [];

  for (const item of plan) {
    if (item.action === "never") continue;
    try {
      if (item.action === "skip-modified") {
        fs.copyFileSync(path.join(src, item.rel), path.join(target, `${item.rel}.new`));
        skipped.push(item.rel);
        continue;
      }
      copyInto(src, target, item.rel);
      if (item.action === "new") added += 1;
      else updated += 1;
    } catch (err) {
      failed.push(item.rel);
      fail(`更新 ${item.rel} 失败`, err && err.message ? err.message : String(err));
    }
  }

  // 版本号与清单永远是新的：它们不是用户改的东西。
  let versionLine = "版本号没变";
  try {
    const srcVersion = path.join(src, "VERSION");
    if (fs.existsSync(srcVersion)) {
      fs.copyFileSync(srcVersion, path.join(target, "VERSION"));
      const after = readVersion(target);
      versionLine = fromVer === LEGACY ? `→ ${after}` : `${fromVer} → ${after}`;
    }
  } catch (err) {
    warn("更新 VERSION 失败", err && err.message ? err.message : String(err));
  }

  try {
    const srcManifest = path.join(src, "MANIFEST.json");
    if (fs.existsSync(srcManifest)) fs.copyFileSync(srcManifest, path.join(target, "MANIFEST.json"));
    else genManifest(target); // 新包没带清单，就地重算一份，下次升级才有比对基准
  } catch (err) {
    warn("更新 MANIFEST.json 失败", err && err.message ? err.message : String(err));
  }

  // 注意：清单里跳过的文件仍保留「新版官方哈希」，不改成用户本地版本。
  // 这样下次升级还会判成「改过」继续跳过——代价是重复生成 .new，
  // 换来的是「永远不覆盖用户手改的代码」这条底线不被破。

  // 换完代码再跑库和入口，顺序不能反：新脚本可能要读新表。
  // 优先用目标库自己的便携版 node：当前进程可能正是客户端自带的那个 node，
  // 虽然也能跑，但用便携版更接近平时的执行环境，也不会被自己的拦截逻辑误伤。
  const runner = portableNodeOf(target);
  if (!runner && judgeNodePath(process.execPath, target).level === "blocked") {
    warn(
      "目标库没装便携版 Node，收尾脚本用的是当前这个借来的 node",
      "升级本身不受影响；但 MCP 配置和定时任务还指着客户端的 node，建议按 START-HERE 第 2 步补一个便携版"
    );
  }

  if (checkSqlite()) {
    initDatabase(target);
    runScript(path.join(".scripts", "render-mirrors.js"), "重建 AI 入口", target, runner || process.execPath);
  } else {
    fail("没有可用的 SQLite 驱动，跳过了建库和重建入口", "代码已经换好了；补好 Node 之后再跑一次 node setup.js 就行");
  }

  say("");
  say("  ── 升级结果 ──");
  say(`  版本：${versionLine}`);
  say(`  更新 ${updated} 项，新增 ${added} 项，跳过 ${skipped.length} 项（你改过的，没动）`);
  say(`  备份 ${backedUp} 个文件：${backedUp ? backupDir : "无需备份（没有要覆盖的）"}`);

  if (skipped.length) {
    say("");
    say("  这几项你本地改过，保留了你的版本，新版放在同目录的 .new 文件里：");
    for (const rel of skipped) say(`    · ${rel} → ${rel}.new`);
    say("  想合并就自己比一下；不合并也没关系，你的版本继续生效。");
  }

  if (failed.length) {
    say("");
    say(`  有 ${failed.length} 个文件没换成（见下面 [失败]）。文件还在，只是没更新。`);
  }

  if (legacy) {
    say("");
    say("  这是你第一次带清单升级，动之前已把旧的 .scripts/、setup.js 和根目录手册整套备份。");
    say("  如果你以前手动改过脚本，去备份目录里对着看，需要的合回来。");
  }

  writeHook();

  say("");
  printReport();
  say("");
  if (!report.fail.length) {
    say("  升级完成。把客户端完全退出再重开，就能用新版本了。");
  } else {
    say("  升级没全成，看上面 [失败] 那几行。文件都还在，只是没换全。");
  }
  say("");

  // 升级失败必须以非零退出码出去，否则外面（AI 或脚本）会以为成功了
  process.exitCode = report.fail.length ? 1 : 0;
}



function main() {
  // 发版前重算清单：只写 MANIFEST.json，别的什么都不碰
  if (GEN_MANIFEST) {
    genManifest();
    return;
  }

  say("");
  say(UPDATE_FLAG || UPGRADE_TO_FLAG ? "  外置大脑 · 升级（纯本地，不联网）" : "  外置大脑 · 安装器");
  say("  " + "─".repeat(34));
  say("");
  const localVer = readVersion(ROOT);
  say(
    localVer
      ? `  本地版本：v${localVer}`
      : "  本地版本：未知（没有 VERSION 文件，应该是 0.1.4 或更早）"
  );
  say("");

  if (UPDATE_FLAG) {
    updateInstall(UPDATE_DIR);
    return;
  }

  // 反方向：当前目录是新包，把新版推进用户已有的旧库
  if (UPGRADE_TO_FLAG) {
    if (!UPGRADE_TO_DIR) {
      fail(
        "--upgrade-to 后面要跟旧库的根目录",
        "例：node setup.js --upgrade-to D:\\我的大脑（就是你原来装外置大脑的那个文件夹）"
      );
      printReport();
      process.exitCode = 1;
      return;
    }
    updateInstall(".", path.resolve(ROOT, UPGRADE_TO_DIR));
    return;
  }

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
  writeHook();
  remindBackup();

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

if (require.main === module) {
  main();
} else {
  // 被测试脚本 require 时只导出纯函数，不跑安装
  module.exports = { judgeNodePath, compareVersion, walkSystemFiles, readVersion, normPath };
}
