"use strict";

/**
 * lib/update-status.js —— 读 .brain/update-cache.json，判断要不要提醒「库有新版本」
 *
 * 由自动召回钩子和 brain_briefing 共用，保证两处口径一致。
 * 只读一个缓存文件；缓存不存在、过期、已 dismiss、格式坏，一律返回 null。
 */

const fs = require("fs");
const path = require("path");

const CACHE_REL = path.join(".brain", "update-cache.json");
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

function readUpdateStatus(vault) {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(vault, CACHE_REL), "utf8"));
    if (!cache || !cache.stale || !cache.local || !cache.remote) return null;
    if (cache.dismissed && cache.dismissed === cache.remote) return null;
    const seenAt = Date.parse(cache.firstSeenAt || cache.checkedAt || "");
    if (!seenAt || Date.now() - seenAt > MAX_AGE_MS) return null;
    return {
      local: String(cache.local),
      remote: String(cache.remote),
      releasedAt: cache.releasedAt || null,
      notes: cache.notes || null,
      diff: cache.diff || null,
    };
  } catch (err) {
    return null;
  }
}

function formatUpdateNotice(status, vault) {
  if (!status) return null;
  const scriptRel = ".scripts/check-update.js";
  return (
    `【库版本】本地 v${status.local}｜最新 v${status.remote}` +
    (status.releasedAt ? `（${status.releasedAt}）` : "") +
    `。第一句顺口提一句「库有新版本，要不要我帮你更新」；` +
    `用户说「知道了」就跑 node ${scriptRel} --dismiss ${status.remote}，之后不再提。` +
    `不催、不展开清单。`
  );
}

module.exports = { readUpdateStatus, formatUpdateNotice, CACHE_REL, MAX_AGE_MS };
