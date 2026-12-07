#!/usr/bin/env node
"use strict";

/**
 * check-update.js —— 检查模板库是否有新版本，结果写到 .brain/update-cache.json
 *
 * 用法：
 *   node .scripts/check-update.js            # 24h 内不重复联网；有新版才落缓存
 *   node .scripts/check-update.js --force    # 强制联网
 *   node .scripts/check-update.js --diff     # 附带「哪些文件可覆盖 / 你改过哪些」两份清单
 *   node .scripts/check-update.js --dismiss 0.1.7   # 用户说「知道了」，这版不再提醒
 *
 * 设计约束：
 *   1. 只读公开文件，不上报任何数据。
 *   2. 任何失败（断网、404、JSON 坏、无 fetch）都静默退出，退出码 0，旧缓存不动。
 *   3. 只写 .brain/update-cache.json 一个文件；不碰数据库、不改笔记。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const VAULT = path.resolve(__dirname, "..");
const CACHE_FILE = path.join(VAULT, ".brain", "update-cache.json");
const VERSION_FILE = path.join(VAULT, "VERSION");
const MANIFEST_FILE = path.join(VAULT, "MANIFEST.json");

const REPO = "friid-x/external-brain";
const SOURCES = [
  `https://raw.githubusercontent.com/${REPO}/main/version.json`,
  `https://cdn.jsdelivr.net/gh/${REPO}@main/version.json`,
];
const MANIFEST_SOURCES = [
  `https://raw.githubusercontent.com/${REPO}/main/MANIFEST.json`,
  `https://cdn.jsdelivr.net/gh/${REPO}@main/MANIFEST.json`,
];

const THROTTLE_MS = 24 * 3600 * 1000;
const TIMEOUT_MS = 3000;
const LIST_LIMIT = 12;

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    return "";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return null;
  }
}

function writeCache(data) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    // 写不进去就算了，不影响对话
  }
}

// 版本号解析：去掉前导 v/V，数字部分单独比；-beta / -rc 之类算预发布，
// 比同数字的正式版旧。原来按 [.+-] 一起切会把 "v1" 读成 NaN→0，漏报更新。
function parseVersion(v) {
  const s = String(v || "0").trim().toLowerCase().replace(/^v/, "");
  const dash = s.indexOf("-");
  const core = dash === -1 ? s : s.slice(0, dash);
  const pre = dash === -1 ? "" : s.slice(dash + 1);
  const nums = core.split(".").map((n) => parseInt(n, 10) || 0);
  return { nums, pre };
}

function cmpVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa.nums[i] || 0;
    const y = pb.nums[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  // 数字部分相同：正式版 > 预发布版
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  // 两边都预发布：把 beta2 / beta10 拆成「文字 + 数字」，数字按数值比
  const ma = /^([a-z]*)(\d*)$/.exec(pa.pre) || [pa.pre, pa.pre, ""];
  const mb = /^([a-z]*)(\d*)$/.exec(pb.pre) || [pb.pre, pb.pre, ""];
  if (ma[1] !== mb[1]) return ma[1] < mb[1] ? -1 : 1;
  const na = parseInt(ma[2], 10) || 0;
  const nb = parseInt(mb[2], 10) || 0;
  return na === nb ? 0 : na > nb ? 1 : -1;
}

// 多个源同时问，取版本号最高的那个：
// GitHub raw 刚发版时常有几分钟边缘缓存，此时 jsDelivr 反而已是新的；
// 只认第一个成功响应会漏报，取最大值最稳。
async function fetchAll(urls) {
  const out = [];
  if (typeof fetch !== "function") {
    debug("no fetch in this node runtime");
    return out;
  }
  for (const url of urls) {
    let timer = null;
    try {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { "cache-control": "no-cache" },
      });
      if (!res || !res.ok) {
        debug(`http ${res ? res.status : "?"} ${url}`);
        continue;
      }
      const data = await res.json();
      if (data && data.version) out.push(data);
      else debug(`no version field ${url}`);
    } catch (err) {
      debug(`${err && err.name}: ${err && err.message} ${url}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return out;
}

function pickHighest(infos) {
  let best = null;
  for (const info of infos) {
    if (!info || !info.version) continue;
    if (!best || cmpVersion(info.version, best.version) > 0) best = info;
  }
  return best;
}

function debug(message) {
  if (process.env.BRAIN_UPDATE_DEBUG) {
    try {
      process.stderr.write(`[check-update] ${message}\n`);
    } catch (err) {
      // ignore
    }
  }
}

function sha256(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (err) {
    return null;
  }
}

function buildDiff(remoteManifest) {
  const localManifest = readJson(MANIFEST_FILE);
  const localFiles = (localManifest && localManifest.files) || {};
  const remoteFiles = (remoteManifest && remoteManifest.files) || {};
  const safe = [];
  const modified = [];
  const added = [];
  const untracked = [];

  for (const relPath of Object.keys(remoteFiles)) {
    const abs = path.join(VAULT, relPath);
    if (!fs.existsSync(abs)) {
      added.push(relPath);
      continue;
    }
    const baseline = localFiles[relPath];
    if (!baseline) {
      // 本地清单没登记这个文件（老版本清单口径不同 / 手动加的），
      // 判断不了你有没有改过，单列一栏，别冒充「你改过」
      untracked.push(relPath);
      continue;
    }
    const actual = sha256(abs);
    // 本地文件与「你当初装的那版」注册的哈希一致 => 你没动过，可安全覆盖
    if (actual && actual === baseline) safe.push(relPath);
    else modified.push(relPath);
  }

  const trim = (list) => list.slice(0, LIST_LIMIT);
  return {
    safeToReplace: trim(safe),
    modifiedByUser: trim(modified),
    newFiles: trim(added),
    notTracked: trim(untracked),
    safeCount: safe.length,
    modifiedCount: modified.length,
    newCount: added.length,
    notTrackedCount: untracked.length,
  };
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return null;
  const next = process.argv[idx + 1];
  return next && !next.startsWith("--") ? next : "";
}

async function main() {
  const local = readText(VERSION_FILE);
  if (!local) return;

  const cache = readJson(CACHE_FILE) || {};
  const dismissedArg = argValue("--dismiss");

  if (dismissedArg) {
    // 用户可能手打成 v1.2；统一存成缓存里的 remote 原值，保证读取端 === 能对上
    cache.dismissed =
      cache.remote && cmpVersion(dismissedArg, cache.remote) === 0
        ? cache.remote
        : dismissedArg;
    cache.local = cache.local || local;
    writeCache(cache);
    return;
  }

  const force = process.argv.includes("--force");
  const wantDiff = process.argv.includes("--diff");
  const checkedAt = cache.checkedAt ? Date.parse(cache.checkedAt) : 0;
  const fresh = checkedAt && Date.now() - checkedAt < THROTTLE_MS;

  if (fresh && !force) {
    if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(cache));
    return;
  }

  const override = String(process.env.BRAIN_UPDATE_URL || "").trim();
  const sources = override ? [override] : SOURCES;
  const remoteInfo = pickHighest(await fetchAll(sources));

  // 拿不到远端：保留旧缓存，什么都不写（断网是常态，不该让缓存变成噪音）
  if (!remoteInfo) {
    if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(cache));
    return;
  }

  const remote = String(remoteInfo.version || "").trim();
  if (!remote) return;

  const stale = cmpVersion(remote, local) > 0;
  const samePending = cache.stale && cache.remote === remote;
  const next = {
    checkedAt: new Date().toISOString(),
    local,
    remote,
    releasedAt: remoteInfo.date || null,
    notes: remoteInfo.notes || null,
    stale,
    dismissed: cache.dismissed && cmpVersion(cache.dismissed, remote) === 0 ? remote : null,
    firstSeenAt: stale && samePending ? cache.firstSeenAt || new Date().toISOString() : stale ? new Date().toISOString() : null,
    diff: stale ? cache.diff || null : null,
  };

  if (stale && wantDiff) {
    const manifests = await fetchAll(MANIFEST_SOURCES);
    const remoteManifest =
      manifests.find((m) => String(m.version || "") === remote) || pickHighest(manifests);
    if (remoteManifest) next.diff = buildDiff(remoteManifest);
  }

  writeCache(next);
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(next));
}

main().catch(() => {}).finally(() => process.exit(0));
