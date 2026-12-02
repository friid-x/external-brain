#!/usr/bin/env node
"use strict";

/**
 * ingest-legacy.js —— 把库内现有 Markdown 原稿只读灌入 SQLite（T1.1）
 *
 * 规则：
 *   - 只读遍历库内所有 .md（排除 .obsidian/.git/.workbuddy/.scripts/node_modules/state/.trash/.agents/_对话候选）。
 *   - 卡/ 为 brain.sqlite 单向生成的镜像，不属于原稿，绝不回灌，扫描时排除；
 *     根目录的 待裁决清单.md 同属脚本单向生成件，一并排除（见 EXCLUDED_ROOT_FILES）。
 *   - 原文按字节算 sha256，一字不改写入 sources（origin_type='legacy_md'、is_frozen=1），重复运行幂等。
 *   - 路径含「AI维护日志」或文件名为 _规则.md / _自动化.md / _长期记忆维护手册.md 时 tier_weight=0.2，其余 1.0。
 *   - 按段落切片（每片 <= 600 字，重叠 80 字）写入 chunks，并同步重建 chunks_fts。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { openBrainDb, initSchema, getDbPath, tokenizeZh } = require("./lib/brain-db");
// 根目录只扫正式目录，名单直接从 search-core 取，避免两份硬编码各自漂移。
// 曾经是黑名单（只排 .runtime 之类），结果用户自建的「读书笔记/」进了库、
// 检索侧却按白名单挡掉，表现成「入了库永远搜不到」，还不报错。
const { FORMAL_DIRS } = require("./lib/search-core");

const VAULT_ROOT = path.resolve(__dirname, "..");

const EXCLUDED_DIRS = new Set([
  ".obsidian",
  ".git",
  ".workbuddy",
  ".scripts",
  "node_modules",
  "state",
  ".trash",
  ".agents",
  ".brain",
  // START-HERE 第 2 步会在这个目录里解压 Portable Node，
  // 里面有几十个 .md（CHANGELOG / README），不排除的话会被当笔记吃进库，
  // 一次就污染两百多条切片，检索全是 Node 的文档。
  ".runtime",
  "卡",
  // 卡/ 整体排除，含 卡/_历史；历史归档只由 render-mirrors 生成，绝不回灌成新笔记。
  // examples/ 是脱敏样例，里面的 日记/健康 等同名子目录不能被当用户的真笔记索引
  "examples",
  "_对话候选",
]);

/** 根目录下因为不在 formal 白名单而被跳过的目录名。只用于同步结束时提醒用户，不参与逻辑。 */
const skippedRootDirs = new Set();

/**
 * 这些目录不索引是设计如此，不该提醒用户「你没索引到」。
 * （收件箱是先丢后分类的暂存区、卡/ 是生成物、assets 和 _模板 不是笔记。）
 */
const QUIET_UNINDEXED_DIRS = new Set([
  "00-收件箱",
  "assets",
  "_归档",
  "_模板",
  "_导出",
  "_对话候选",
  "卡",
  "examples",
  "archive",
  "templates",
]);

/**
 * 根目录由脚本单向生成的镜像/清单：不是原稿，绝不回灌。
 * 卡/ 目录同理整体排除；这里只针对根目录散件，子目录同名文件不受影响。
 */
const EXCLUDED_ROOT_FILES = new Set([
  "待裁决清单.md",
  // 以下是自动生成的镜像与项目文档，不是用户原稿，回灌会让检索全是自我引用
  "AGENTS.md",
  "GEMINI.md",
  "_近期.md",
  "_否决.md",
  "README.md",
  "START-HERE.md",
  "IMPORT-CHAT.md",
  "AUTOMATION.md",
]);

const LOW_TIER_FILENAMES = new Set([
  "_规则.md",
  "_自动化.md",
  "_长期记忆维护手册.md",
]);

const MAX_CHUNK_CHARS = 600;
const CHUNK_OVERLAP_CHARS = 80;

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/**
 * 只读扫描库内全部 .md 文件（返回绝对路径 + 以 / 分隔的相对路径）。
 */
function scanMarkdownFiles(rootDir) {
  const root = path.resolve(rootDir || VAULT_ROOT);
  const results = [];
  skippedRootDirs.clear();

  function walk(absDir, relDir) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`无法读取目录 ${absDir}：${err.message}`);
    }

    for (const entry of entries) {
      const name = entry.name;
      const relPath = relDir ? `${relDir}/${name}` : name;

      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(name.toLowerCase())) continue;
        // 根目录下的子目录必须属于正式目录白名单，否则跳过。
        // 这样「入库的笔记一定能被搜到」，不会出现静默失效的中间态。
        // 用户想加分类，就在 日记/项目/档案 这类正式目录下建子目录，名字随意。
        if (!relDir && !FORMAL_DIRS.has(name)) {
          skippedRootDirs.add(name);
          continue;
        }
        walk(path.join(absDir, name), relPath);
        continue;
      }

      if (entry.isFile() && name.toLowerCase().endsWith(".md")) {
        // 根目录的自动生成清单不入原稿扫描（否则 sources 与实际篇数会差 1，且会被当旧笔记回灌）
        if (!relDir && EXCLUDED_ROOT_FILES.has(name)) continue;
        results.push({
          abs_path: path.join(absDir, name),
          rel_path: relPath.split(path.sep).join("/"),
        });
      }
    }
  }

  walk(root, "");
  results.sort((a, b) => a.rel_path.localeCompare(b.rel_path, "zh-CN"));
  return results;
}

function tierWeightFor(relPath) {
  const normalized = relPath.replace(/\\/g, "/");
  const fileName = path.posix.basename(normalized);
  if (normalized.includes("AI维护日志")) return 0.2;
  if (LOW_TIER_FILENAMES.has(fileName)) return 0.2;
  if (normalized.startsWith("档案/人物/") && !fileName.startsWith("_")) return 2.0;
  if (normalized === "档案/生活偏好与临时状态.md") return 1.5;
  if (fileName === "_人物跨账号索引.md") return 1.5;
  if (normalized.startsWith("档案/聊天记录")) return 0.4;
  return 1.0;
}

function sourceUidFor(relPath) {
  return `legacy_md:${relPath.replace(/\\/g, "/")}`;
}

function titleFor(relPath) {
  return path.posix.basename(relPath.replace(/\\/g, "/")).replace(/\.md$/i, "");
}

function eventDateFor(relPath) {
  const matched = relPath.match(/\d{4}-\d{2}-\d{2}/);
  return matched ? matched[0] : null;
}

function parseFrontmatterMeta(rawContent, relPath) {
  const normalized = relPath.replace(/\\/g, "/");
  const fileName = path.posix.basename(normalized);
  const isChat = normalized.startsWith("档案/聊天记录") && fileName !== "_人物跨账号索引.md";
  const text = String(rawContent || "").replace(/\r\n/g, "\n");
  const meta = { isChat, entity: "", platform: "", fallbackEndDate: null, recentCheckDate: null };

  let yaml = "";
  if (text.startsWith("---\n")) {
    const endIdx = text.indexOf("\n---", 4);
    if (endIdx !== -1) yaml = text.slice(4, endIdx);
  }

  const getField = (key) => {
    if (!yaml) return "";
    const m = yaml.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };

  const recentCheck = getField("最近核对");
  if (/^\d{4}-\d{2}-\d{2}$/.test(recentCheck)) meta.recentCheckDate = recentCheck;

  if (!isChat) return meta;

  const stdName = getField("同人标准名");
  const session = getField("会话").replace(/[（(][^）)]*[）)]/g, "").trim();
  const baseName = fileName
    .replace(/\.md$/i, "")
    .replace(/^(?:570_|F_|QQ0364_|QQ7930_)/, "")
    .replace(/[（(]\d{5,12}[）)]$/, "")
    .trim();
  meta.entity = stdName || session || baseName || fileName;

  const account = getField("来源账号");
  if (account.includes("570") || fileName.startsWith("570_")) meta.platform = "微信570";
  else if (account.includes("老号") || fileName.startsWith("F_")) meta.platform = "微信老号F";
  else if (account.includes("主号") || account.includes("3221430364") || fileName.startsWith("QQ0364_")) meta.platform = "QQ主号";
  else if (account.includes("小号") || account.includes("1130487930") || fileName.startsWith("QQ7930_")) meta.platform = "QQ小号";
  else meta.platform = "聊天存档";

  const span = getField("时间跨度");
  const datesInSpan = span.match(/\d{4}-\d{2}-\d{2}/g);
  if (datesInSpan && datesInSpan.length) {
    meta.fallbackEndDate = datesInSpan[datesInSpan.length - 1];
  }
  return meta;
}

function decorateChunk(piece, relPath, title, fileEventDate, meta) {
  if (meta && meta.isChat) {
    const dates = [];
    for (const m of String(piece).matchAll(/\[(\d{4}-\d{2}-\d{2})/g)) {
      dates.push(m[1]);
    }
    let chunkDate = null;
    let dateLabel = "历史";
    if (dates.length > 0) {
      dates.sort();
      const minD = dates[0];
      const maxD = dates[dates.length - 1];
      chunkDate = maxD;
      dateLabel = minD === maxD ? minD : `${minD}~${maxD}`;
    } else if (meta.fallbackEndDate || fileEventDate) {
      chunkDate = meta.fallbackEndDate || fileEventDate;
      dateLabel = chunkDate;
    }
    return {
      text: `[${dateLabel} | ${meta.entity} | ${meta.platform}]\n${piece}`,
      eventDate: chunkDate,
    };
  }

  const chunkDate = (meta && meta.recentCheckDate) || fileEventDate || null;
  const dateLabel = chunkDate || "长期";
  return {
    text: `[${dateLabel} | ${title}]\n${piece}`,
    eventDate: chunkDate,
  };
}

/**
 * 段落优先切片：每片 <= 600 字；相邻片重叠 80 字。
 */
function chunkText(rawText) {
  const text = String(rawText === null || rawText === undefined ? "" : rawText).replace(/\r\n/g, "\n");
  const chars = Array.from(text);
  const total = chars.length;
  const chunks = [];
  let start = 0;

  while (start < total) {
    let end = Math.min(start + MAX_CHUNK_CHARS, total);

    // 未到结尾时，尽量切在段落边界（空行），避免句子被拦腰截断
    if (end < total) {
      const searchFloor = Math.max(start + Math.floor(MAX_CHUNK_CHARS / 2), end - 200);
      for (let i = end; i > searchFloor; i -= 1) {
        if (chars[i - 1] === "\n" && chars[i - 2] === "\n") {
          end = i;
          break;
        }
      }
    }

    const piece = chars.slice(start, end).join("").trim();
    if (piece) chunks.push(piece);

    if (end >= total) break;
    start = Math.max(0, end - CHUNK_OVERLAP_CHARS);
    if (start >= end) break;
  }

  return chunks;
}

function ingestLegacy(opts = {}) {
  const forceRebuildChunks = Boolean(opts && opts.rebuildChunks);
  const dbPath = getDbPath();
  const db = openBrainDb(dbPath);
  initSchema(db);

  const files = scanMarkdownFiles(VAULT_ROOT);
  if (files.length === 0) {
    throw new Error("未扫描到任何 .md 文件");
  }

  const stats = {
    scanned: files.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    pruned: 0,
    chunks: 0,
  };

  const selectAllLegacyUids = db.prepare(
    "SELECT source_uid FROM sources WHERE origin_type = 'legacy_md'"
  );
  const deleteSourceByUid = db.prepare(
    "DELETE FROM sources WHERE source_uid = ?"
  );

  const selectSource = db.prepare(
    "SELECT id, content_sha256, is_frozen, tier_weight FROM sources WHERE source_uid = ?"
  );
  const countChunks = db.prepare(
    "SELECT COUNT(*) AS n FROM chunks WHERE parent_type = 'source' AND parent_id = ?"
  );
  const upsertSource = db.prepare(`
    INSERT INTO sources
      (source_uid, origin_type, original_path, title, event_date, raw_content, content_sha256, is_frozen, tier_weight)
    VALUES
      (?, 'legacy_md', ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(source_uid) DO UPDATE SET
      original_path = excluded.original_path,
      title = excluded.title,
      event_date = excluded.event_date,
      raw_content = excluded.raw_content,
      content_sha256 = excluded.content_sha256,
      is_frozen = 1,
      tier_weight = excluded.tier_weight
  `);
  const updateSourceTier = db.prepare(
    "UPDATE sources SET tier_weight = ? WHERE source_uid = ?"
  );
  const updateChunksTier = db.prepare(
    "UPDATE chunks SET tier_weight = ? WHERE parent_type = 'source' AND parent_id = ?"
  );
  const deleteChunks = db.prepare(
    "DELETE FROM chunks WHERE parent_type = 'source' AND parent_id = ?"
  );
  const insertChunk = db.prepare(`
    INSERT INTO chunks
      (parent_type, parent_id, display_ref, event_date, chunk_index, chunk_text, tokenized_text, tier_weight, content_sha256)
    VALUES
      ('source', ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const file of files) {
      const buffer = fs.readFileSync(file.abs_path);
      const digest = sha256(buffer);
      const rawContent = buffer.toString("utf8");
      const uid = sourceUidFor(file.rel_path);
      const tierWeight = tierWeightFor(file.rel_path);
      const title = titleFor(file.rel_path);
      const eventDate = eventDateFor(file.rel_path);

      const existing = selectSource.get(uid);
      const existingChunkCount = existing ? Number(countChunks.get(uid).n || 0) : 0;
      const contentUnchanged =
        !forceRebuildChunks &&
        Boolean(existing) &&
        existing.content_sha256 === digest &&
        Number(existing.is_frozen) === 1 &&
        (existingChunkCount > 0 || rawContent.trim() === "");

      if (contentUnchanged) {
        if (Number(existing.tier_weight) !== tierWeight) {
          updateSourceTier.run(tierWeight, uid);
          updateChunksTier.run(tierWeight, uid);
          stats.updated += 1;
        } else {
          stats.unchanged += 1;
        }
        continue;
      }

      upsertSource.run(uid, file.rel_path, title, eventDate, rawContent, digest, tierWeight);

      deleteChunks.run(uid);
      const meta = parseFrontmatterMeta(rawContent, file.rel_path);
      const pieces = chunkText(rawContent);
      pieces.forEach((piece, index) => {
        const decorated = decorateChunk(piece, file.rel_path, title, eventDate, meta);
        insertChunk.run(
          uid,
          file.rel_path,
          decorated.eventDate,
          index,
          decorated.text,
          tokenizeZh(decorated.text),
          tierWeight,
          sha256(Buffer.from(decorated.text, "utf8"))
        );
      });

      stats.chunks += pieces.length;
      if (existing) stats.updated += 1;
      else stats.inserted += 1;
    }

    const activeUids = new Set(files.map((f) => sourceUidFor(f.rel_path)));
    for (const row of selectAllLegacyUids.all()) {
      if (!activeUids.has(row.source_uid)) {
        deleteChunks.run(row.source_uid);
        deleteSourceByUid.run(row.source_uid);
        stats.pruned += 1;
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackErr) {
      // 事务可能已自动回滚，忽略
    }
    throw err;
  }

  // chunks 内容重建后同步重建 FTS 外部内容索引
  db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");

  db.close();

  console.log(`[ingest-legacy] 扫描 ${stats.scanned} 篇 .md`);
  console.log(`[ingest-legacy] 新增 ${stats.inserted} / 更新 ${stats.updated} / 未变 ${stats.unchanged}`);
  if (stats.pruned > 0) {
    console.log(`[ingest-legacy] 清理已删/改名旧源 ${stats.pruned} 篇`);
  }
  console.log(`[ingest-legacy] 写入 chunks ${stats.chunks} 条`);
  // 白名单之外的自建文件夹不会进索引，以前是完全静默的：用户建个「读书笔记/」
  // 写半年，检索永远 0 篇，还不知道为什么。这里主动说一句，把静默失效变成可见提醒。
  const lonely = [...skippedRootDirs].filter(
    (name) =>
      !name.startsWith(".") &&
      !EXCLUDED_DIRS.has(name.toLowerCase()) &&
      !QUIET_UNINDEXED_DIRS.has(name)
  );
  if (lonely.length) {
    console.log(
      `[ingest-legacy] 提醒：根目录这些文件夹没有被索引 —— ${lonely.join("、")}。` +
        `要能被搜到，请移到 日记/健康/项目/学习笔记 里面（子目录随意建）。`
    );
  }
  console.log(`[ingest-legacy] DB: ${dbPath}`);

  return stats;
}

module.exports = {
  VAULT_ROOT,
  EXCLUDED_DIRS,
  EXCLUDED_ROOT_FILES,
  MAX_CHUNK_CHARS,
  CHUNK_OVERLAP_CHARS,
  sha256,
  scanMarkdownFiles,
  tierWeightFor,
  sourceUidFor,
  titleFor,
  eventDateFor,
  parseFrontmatterMeta,
  decorateChunk,
  chunkText,
  ingestLegacy,
};

if (require.main === module) {
  try {
    ingestLegacy({ rebuildChunks: process.argv.includes("--rebuild-chunks") });
  } catch (err) {
    console.error(`[ingest-legacy] 失败：${err.message}`);
    process.exitCode = 1;
  }
}
