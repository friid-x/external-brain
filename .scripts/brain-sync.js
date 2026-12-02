#!/usr/bin/env node
"use strict";

/**
 * brain-sync.js —— 外置大脑增量同步入口（计划任务调用）
 *
 * 只做两件事：
 *   1. ingest-legacy.js：扫描库内 .md，按 content_sha256 比对，只写新增/改动；
 *   2. build-vectors.js：只补没有向量或内容变过的切片。
 *
 * 两者都幂等，重复跑不会重复写入；未改动的文件一律跳过。
 * 库路径按本文件位置推导，换电脑、换目录都不用改代码。
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SCRIPTS = path.join(ROOT, ".scripts");
const LOG = path.join(SCRIPTS, "state", "brain-sync.log");
const LOG_MAX = 200 * 1024;
const STEP_TIMEOUT_MS = 8 * 60 * 1000;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `[${stamp()}] ${line}\n`, "utf8");
  } catch (e) {
    // 日志失败不影响主流程
  }
}

function rotate() {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > LOG_MAX) {
      const lines = fs.readFileSync(LOG, "utf8").split("\n").slice(-200);
      fs.writeFileSync(LOG, lines.join("\n"), "utf8");
    }
  } catch (e) {}
}

function summarize(text) {
  return (text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.includes("ExperimentalWarning") && !l.includes("trace-warnings"))
    .slice(-4)
    .join(" | ");
}

function runStep(label, script) {
  const target = path.join(SCRIPTS, script);
  let result;
  try {
    result = spawnSync(process.execPath, [target], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch (e) {
    log(`${label} 启动失败: ${e.message}`);
    return false;
  }
  const status = result.status;
  const out = summarize((result.stdout || "") + "\n" + (result.stderr || ""));
  log(`${label} 退出码=${status} ${out}`);
  if (status !== 0) {
    log(`${label} 异常输出: ${(result.stderr || "").slice(-300)}`);
  }
  return status === 0;
}

rotate();
log("=== 同步开始 ===");
const ingestOk = runStep("[导入]", "ingest-legacy.js");
const vectorOk = runStep("[向量]", "build-vectors.js");
log(`=== 同步结束 导入=${ingestOk ? "OK" : "失败"} 向量=${vectorOk ? "OK" : "失败"} ===`);
process.exit(ingestOk && vectorOk ? 0 : 1);
