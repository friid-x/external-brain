#!/usr/bin/env node
"use strict";

/**
 * db-snapshot.js —— 给记忆库拍一份「能直接拿去恢复」的一致快照
 *
 * 为什么不直接复制 brain.sqlite：
 *   库跑在 WAL 模式，正在写入时数据有一部分还在 brain.sqlite-wal 里。
 *   只拷主文件可能拿到旧数据，甚至整张表读不出来。
 *   VACUUM INTO 是 SQLite 官方的在线快照，产出一个自包含单文件，不依赖 -wal。
 *
 * 产出（默认在 <库目录>/backups/ 下）：
 *   brain-YYYYMMDD-HHmm.sqlite         每次一份
 *   brain-YYYYMMDD-HHmm.sqlite.sha256  校验值，用来确认这份没坏
 *   默认保留最近 14 份，更旧的自动清掉
 *
 * 用法：
 *   node .scripts/db-snapshot.js
 *   node .scripts/db-snapshot.js --keep=30
 *   node .scripts/db-snapshot.js --dry-run
 *
 * 退出码：0 = 快照可用；1 = 失败（原库一个字都没动）
 */

// 压掉 node:sqlite 的实验提示。必须在 require 之前装好。
const __emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const text = typeof warning === "string" ? warning : (warning && warning.message) || "";
  if (/SQLite/i.test(text) && /experimental/i.test(text)) return;
  return __emitWarning.call(process, warning, ...rest);
};

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { getDbPath } = require("./lib/brain-db");

const ARGS = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const hit = ARGS.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};

const KEEP = Math.max(1, Math.min(365, Number(arg("keep", "14")) || 14));
const DRY_RUN = ARGS.includes("--dry-run");

function pad(n) {
  return String(n).padStart(2, "0");
}

function stamp(d = new Date()) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}`
  );
}

function human(bytes) {
  if (bytes == null) return "?";
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function sha256File(p) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function main() {
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    console.error(`[失败] 找不到记忆库：${dbPath}`);
    console.error("       先跑一次 node setup.js --write-mcp，或确认 BRAIN_DB_DIR 指对了地方。");
    console.error("       （这个脚本不会替你建空库——建出来的空库会把真库盖掉。）");
    process.exit(1);
  }

  const dbDir = path.dirname(dbPath);
  const outDir = path.join(dbDir, "backups");
  const name = `brain-${stamp()}.sqlite`;
  const outPath = path.join(outDir, name);
  const shaPath = `${outPath}.sha256`;
  const srcSize = fs.statSync(dbPath).size;

  console.log("");
  console.log("  记忆库快照");
  console.log("  " + "─".repeat(34));
  console.log(`  源库  ${dbPath}  (${human(srcSize)})`);
  console.log(`  目标  ${outDir}`);

  if (DRY_RUN) {
    console.log("");
    console.log("  --dry-run：只报计划，不写文件。");
    console.log("");
    process.exit(0);
  }

  fs.mkdirSync(outDir, { recursive: true });
  if (fs.existsSync(outPath)) {
    // 同一分钟跑两次：覆盖自己上一次的，不留重名半成品
    fs.rmSync(outPath, { force: true });
    fs.rmSync(shaPath, { force: true });
  }

  let db = null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    // 路径里的反斜杠会破坏 SQL 字符串，统一成正斜杠
    db.exec(`VACUUM INTO '${outPath.replace(/\\/g, "/").replace(/'/g, "''")}'`);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.error(`  [失败] 拍快照时出错：${msg}`);
    console.error("         最常见的原因：客户端正开着在写库。关掉客户端再跑一次。");
    process.exit(1);
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_) {
        /* 关不上也不影响已生成的快照 */
      }
    }
  }

  if (!fs.existsSync(outPath)) {
    console.error("  [失败] 快照文件没生成出来。");
    process.exit(1);
  }

  // 自检：能打开、不是空壳，才算成功
  const outSize = fs.statSync(outPath).size;
  let tableCount = -1;
  try {
    const { DatabaseSync } = require("node:sqlite");
    const check = new DatabaseSync(outPath);
    tableCount = check.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table'").get().c;
    check.close();
  } catch (err) {
    console.error("  [失败] 快照打不开，已经删掉，别拿它去恢复。");
    fs.rmSync(outPath, { force: true });
    process.exit(1);
  }

  const digest = sha256File(outPath);
  fs.writeFileSync(shaPath, `${digest}  ${name}\n`, "utf8");

  console.log("");
  console.log(`  [完成] ${name}  ${human(outSize)}  表 ${tableCount} 张`);
  console.log(`  [完成] 校验值 ${digest.slice(0, 16)}…  已写入同名 .sha256`);

  // 清理旧快照：只认自己命名格式的文件，别人的文件一律不碰
  const olds = fs
    .readdirSync(outDir)
    .filter((f) => /^brain-\d{8}-\d{4}\.sqlite$/.test(f))
    .sort()
    .reverse();
  const drop = olds.slice(KEEP);
  for (const f of drop) {
    fs.rmSync(path.join(outDir, f), { force: true });
    fs.rmSync(path.join(outDir, `${f}.sha256`), { force: true });
  }
  if (drop.length) console.log(`  [清理] 删掉 ${drop.length} 份过旧的，保留最近 ${KEEP} 份`);
  else console.log(`  [保留] 现有 ${olds.length} 份，上限 ${KEEP} 份`);

  console.log("");
  console.log("  恢复办法：把另一份备份文件夹里的 brain.sqlite 换成这份，再删掉同目录的");
  console.log("  brain.sqlite-wal 和 brain.sqlite-shm，然后重启客户端。");
  console.log("");
}

main();
