"use strict";

/**
 * local-embed.js —— 离线中文轻量向量（T2.2）
 *
 * 约束：
 *   - 不编译、不常驻、不付费；@huggingface/transformers 为可选依赖。
 *   - 未安装 / 加载失败 / 推理失败时，isEmbedAvailable() 返回 false，
 *     embedText() 返回 null，任何调用方都必须自动降级纯 FTS5，绝不抛异常。
 *   - 模型：Xenova/bge-small-zh-v1.5（dtype q8，512 维）。
 *   - 首次下载走 hf-mirror；本地缓存存在后切 allowRemoteModels = false 永久离线。
 *   - 查询侧拼接 bge 官方中文检索前缀，pooling=cls、normalize=true。
 */

const fs = require("fs");
const path = require("path");

const MODEL_ID = "Xenova/bge-small-zh-v1.5";
const DIMS = 512;
const QUERY_PREFIX = "为这个句子生成表示以用于检索相关文章：";

const state = {
  available: null, // null=未探测 / true / false
  pipeline: null,
  loading: null,
  reason: null,
  offline: null,
};

/** 与 brain-db 的 getDbDir 同口径，但不创建目录（避免只读调用产生副作用）。 */
function dbDirWithoutCreate() {
  const override = process.env.BRAIN_DB_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(path.resolve(__dirname, "..", ".."), ".brain");
}

function cacheDir() {
  return path.join(dbDirWithoutCreate(), "hf-cache");
}

function packageResolvable() {
  try {
    require.resolve("@huggingface/transformers");
    return true;
  } catch (err) {
    return false;
  }
}

/** 判断本地是否已有该模型缓存（兼容 HF 的 models--Xenova--... 与直接目录两种布局）。 */
function hasLocalModelCache() {
  const root = cacheDir();
  const needles = ["bge-small-zh-v1.5", "models--Xenova--bge-small-zh-v1.5"];
  const walk = (dir, depth) => {
    if (depth > 6) return false;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return false;
    }
    for (const entry of entries) {
      if (needles.some((n) => entry.name.includes(n))) return true;
      if (entry.isDirectory() && walk(path.join(dir, entry.name), depth + 1)) return true;
    }
    return false;
  };
  return walk(root, 0);
}

/**
 * 同步可用性判断：
 *   - 没装依赖 → false；
 *   - 已经探测失败 → false；
 *   - 已加载成功 → true；
 *   - 尚未加载但依赖存在 → true（允许首次下载模型）。
 */
function isEmbedAvailable() {
  if (state.available === false) return false;
  if (state.available === true) return true;
  return packageResolvable();
}

async function ensurePipeline() {
  if (state.pipeline) return state.pipeline;
  if (!packageResolvable()) {
    state.available = false;
    state.reason = "@huggingface/transformers 未安装";
    return null;
  }
  if (!state.loading) {
    state.loading = (async () => {
      const mod = await import("@huggingface/transformers");
      const { pipeline, env } = mod;
      if (!pipeline || !env) throw new Error("transformers 模块缺少 pipeline/env");

      env.remoteHost = "https://hf-mirror.com/";
      env.cacheDir = path.join(dbDirWithoutCreate(), "hf-cache");

      const cached = hasLocalModelCache();
      if (cached) {
        env.allowRemoteModels = false;
        state.offline = true;
      } else {
        state.offline = false;
      }

      // 先确保缓存目录存在，再交给 transformers 决定是命中缓存还是下载
      try {
        fs.mkdirSync(env.cacheDir, { recursive: true });
      } catch (err) {
        // 目录创建失败不阻断后续尝试
      }

      const pipe = await pipeline("feature-extraction", MODEL_ID, { dtype: "q8" });
      if (typeof pipe !== "function") throw new Error("feature-extraction pipeline 不可调用");

      state.pipeline = pipe;
      state.available = true;
      state.reason = null;
      return pipe;
    })()
      .catch((err) => {
        state.available = false;
        state.pipeline = null;
        state.reason = err && err.message ? err.message : String(err);
        state.loading = null;
        return null;
      });
  }
  return state.loading;
}

/**
 * 文本 → 512 维 Float32Array（已 L2 归一）。
 * 任何异常都吞掉并返回 null，保证检索链不崩。
 */
async function embedText(text, isQuery = false) {
  if (!isEmbedAvailable()) return null;
  const pipe = await ensurePipeline();
  if (!pipe) return null;

  try {
    const input = (isQuery ? QUERY_PREFIX : "") + String(text == null ? "" : text);
    if (!input.trim()) return null;

    const output = await pipe(input, { pooling: "cls", normalize: true });
    let raw = null;
    if (output && output.data) raw = output.data;
    else if (output && typeof output.tolist === "function") {
      const nested = output.tolist();
      raw = Array.isArray(nested) && Array.isArray(nested[0]) ? nested[0] : nested;
    }
    if (!raw || !raw.length) return null;

    const vec = new Float32Array(DIMS);
    const take = Math.min(DIMS, raw.length);
    for (let i = 0; i < take; i += 1) vec[i] = Number(raw[i]) || 0;

    let norm = 0;
    for (let i = 0; i < DIMS; i += 1) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm);
    if (!norm) return null;
    for (let i = 0; i < DIMS; i += 1) vec[i] /= norm;

    return vec;
  } catch (err) {
    return null;
  }
}

/** 仅测试用：重置探测状态。 */
function resetEmbedState() {
  state.available = null;
  state.pipeline = null;
  state.loading = null;
  state.reason = null;
  state.offline = null;
}

module.exports = {
  MODEL_ID,
  DIMS,
  QUERY_PREFIX,
  cacheDir,
  isEmbedAvailable,
  embedText,
  resetEmbedState,
};
