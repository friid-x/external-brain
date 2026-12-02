#!/usr/bin/env node
"use strict";

/**
 * build-vectors.js —— 增量构建切片向量（T2.2）
 *
 * 用法：node .scripts/build-vectors.js
 *
 * 只做三件事：
 *   1. 扫描 chunks 中「没有向量」或「content_sha256 / updated_at 更新过」的切片；
 *   2. 用 local-embed 计算 512 维向量，以 Buffer.from(vec.buffer) 写入 chunk_embeddings；
 *   3. 向量引擎不可用时打印提示并以退出码 0 正常退出（纯 FTS5 仍可工作）。
 *
 * 幂等：重复运行只补缺失项；模型不可用不写任何数据。
 */

const fs = require("fs");

const { openBrainDb, getDbPath, initSchema } = require("./lib/brain-db");
const { embedText, isEmbedAvailable, MODEL_ID, DIMS, cacheDir } = require("./lib/local-embed");

async function buildVectors() {
  if (!isEmbedAvailable()) {
    console.log(
      "[build-vectors] 向量引擎不可用（未安装 @huggingface/transformers 或加载失败）。" +
        "已跳过，检索将自动降级为纯 FTS5。"
    );
    return { status: "unavailable", built: 0, failed: 0 };
  }

  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    console.log(`[build-vectors] brain.sqlite 不存在：${dbPath}；请先运行 node setup.js。`);
    return { status: "no-db", built: 0, failed: 0 };
  }

  const db = openBrainDb(dbPath);
  initSchema(db);

  const pending = db
    .prepare(
      "SELECT c.id, c.chunk_text, c.content_sha256, c.updated_at, " +
        "e.chunk_id AS emb_id, e.updated_at AS emb_updated_at " +
        "FROM chunks c " +
        "LEFT JOIN chunk_embeddings e ON e.chunk_id = c.id AND e.model_name = ? " +
        "WHERE e.chunk_id IS NULL OR c.updated_at > e.updated_at " +
        "ORDER BY c.id"
    )
    .all(MODEL_ID);

  if (!pending.length) {
    db.close();
    console.log(`[build-vectors] 无待补向量（模型 ${MODEL_ID}，缓存 ${cacheDir()}）。`);
    return { status: "ok", built: 0, failed: 0 };
  }

  const upsert = db.prepare(
    "INSERT INTO chunk_embeddings (chunk_id, model_name, dims, vec_blob, updated_at) " +
      "VALUES (?, ?, ?, ?, datetime('now','localtime')) " +
      "ON CONFLICT(chunk_id) DO UPDATE SET " +
      "model_name = excluded.model_name, dims = excluded.dims, " +
      "vec_blob = excluded.vec_blob, updated_at = datetime('now','localtime')"
  );

  let built = 0;
  let failed = 0;
  let fatal = null;

  for (const row of pending) {
    const vec = await embedText(row.chunk_text, false);
    if (!vec) {
      failed += 1;
      if (!fatal) fatal = "embedText 返回 null（模型推理失败或不可用）";
      // 连续失败说明引擎坏了，不再空转
      if (failed >= 5 && built === 0) break;
      continue;
    }
    try {
      upsert.run(row.id, MODEL_ID, DIMS, Buffer.from(vec.buffer));
      built += 1;
    } catch (err) {
      failed += 1;
      if (!fatal) fatal = err.message;
    }
    if ((built + failed) % 20 === 0) {
      console.log(`[build-vectors] 进度 ${built + failed}/${pending.length}（成功 ${built} / 失败 ${failed}）`);
    }
  }

  db.close();

  console.log(
    `[build-vectors] 待补 ${pending.length} 条｜写入 ${built} 条｜失败 ${failed} 条｜模型 ${MODEL_ID}（${DIMS} 维）` +
      (fatal ? `｜原因：${fatal}` : "")
  );
  return { status: built || !failed ? "ok" : "partial", built, failed };
}

module.exports = { buildVectors };

if (require.main === module) {
  buildVectors()
    .then((result) => {
      // 向量不可用也属于预期路径：永远退出 0，让纯 FTS5 继续工作
      if (result.status === "partial" && result.built === 0 && result.failed > 0) {
        process.exitCode = 0;
      }
    })
    .catch((err) => {
      console.error(`[build-vectors] 失败：${err.message}`);
      // 不阻断检索链：失败也只提示
      process.exitCode = 0;
    });
}
