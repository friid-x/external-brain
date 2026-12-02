#!/usr/bin/env node
"use strict";
/**
 * 语义检索适配层（评估态，不宣称可用）。
 *
 * 定位：只做「能力探测 + 静态评估 + 受约束的调用接口」，不是已上线的语义检索。
 *   - 零第三方依赖，只用 node: 标准库；
 *   - 探测：SEMANTIC_ENDPOINT（仅 localhost/127.0.0.1）/ 本机 ollama 可执行文件，全程不联网；
 *   - available=false 时 embed() 必须抛 SEMANTIC_UNAVAILABLE，绝不返回假向量、绝不外传 Vault 内容；
 *   - local_only=true / upload_allowed=false 是恒真不变量；
 *   - 不新增常驻服务、不下载模型、不改正式笔记。
 *
 * CLI：
 *   node .scripts/lib/semantic.js status      # 探测结果（JSON）
 *   node .scripts/lib/semantic.js evaluate    # 静态评估（JSON）
 * recall.js 的 --json 也会附带本模块 probe() 的结论。
 */
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1"]);

// 仅统计「真实发出的本地 HTTP 请求」尝试次数；评估态 / unavailable 分支恒为 0。
// 暴露给 diagnostics()，让测试可以断言「没有发起任何网络请求」。
let networkAttempts = 0;

function isLocalEndpoint(raw) {
  if (!raw || !String(raw).trim()) return { ok: false, reason: "未设置 SEMANTIC_ENDPOINT" };
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    return { ok: false, reason: "SEMANTIC_ENDPOINT 不是合法 URL" };
  }
  const host = (u.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!LOCAL_HOSTS.has(host)) {
    return { ok: false, reason: `拒绝非本地 endpoint（host=${host || "空"}）；Vault 内容绝不外传` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: `仅允许 http/https 本地 endpoint，实际 ${u.protocol}` };
  }
  return { ok: true, url: u, host };
}

/** 本机 ollama 探测：先真实 --version（不联网），再 PATH 兜底（兼容 Windows .exe）。 */
function detectOllama() {
  try {
    const r = spawnSync("ollama", ["--version"], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
    });
    if (r && !r.error && r.status === 0 && /ollama/i.test(String(r.stdout || ""))) {
      return { found: true, version: String(r.stdout).trim().split("\n")[0] };
    }
  } catch {
    /* 探测失败即视为不可用，绝不当成错误抛出 */
  }
  try {
    for (const d of (process.env.PATH || "").split(path.delimiter)) {
      if (!d) continue;
      if (fs.existsSync(path.join(d, "ollama")) || fs.existsSync(path.join(d, "ollama.exe"))) {
        return { found: true, version: "PATH 命中（未执行）" };
      }
    }
  } catch {
    /* ignore */
  }
  return { found: false, version: null };
}

/**
 * 能力探测。
 * @returns {{available:boolean, provider:string|null, reason:string, model:string|null,
 *            local_only:true, upload_allowed:false, network_attempts:number}}
 */
function probe() {
  const ep = (process.env.SEMANTIC_ENDPOINT || "").trim();
  const disabled = process.env.SEMANTIC_DISABLE === "1";
  const explicit = process.env.SEMANTIC_ENABLED === "1";
  const model = (process.env.SEMANTIC_MODEL || "").trim() || null;
  const base = { local_only: true, upload_allowed: false, model, network_attempts: networkAttempts };

  // 评估态显式锁定：优先级最高，保证任何机器状态下都确定不可用、不发请求。
  if (disabled) {
    return { ...base, available: false, provider: null, reason: "SEMANTIC_DISABLE=1：评估态显式锁定禁用，不发任何请求" };
  }

  const local = isLocalEndpoint(ep);
  if (ep && !local.ok) {
    return { ...base, available: false, provider: null, reason: local.reason };
  }
  if (ep && local.ok && explicit) {
    return {
      ...base,
      available: true,
      provider: "http-local",
      reason: `已显式启用且 endpoint 为本地（${local.host}）；仅本机调用`,
      endpoint: local.url.origin,
    };
  }

  const ol = detectOllama();
  if (ol.found) {
    return {
      ...base,
      available: true,
      provider: "ollama",
      reason: `检测到本地 ollama（${ol.version}）`,
      ollama_version: ol.version,
    };
  }

  const reason =
    "未检测到本地 embedding 能力：无本地 SEMANTIC_ENDPOINT（或虽为本地但未显式 SEMANTIC_ENABLED=1），" +
    "PATH 中无 ollama；当前规模全量词法扫描已足够，语义检索暂缓。";
  return { ...base, available: false, provider: null, reason };
}

function throwUnavailable(reason) {
  const err = new Error(`SEMANTIC_UNAVAILABLE：${reason}`);
  err.name = "SEMANTIC_UNAVAILABLE";
  err.code = "SEMANTIC_UNAVAILABLE";
  throw err;
}

/**
 * 文本向量化接口。
 * - unavailable：同步抛出 SEMANTIC_UNAVAILABLE（便于 assert.throws），绝不返回假向量、绝不发请求。
 * - available 且为本地 HTTP endpoint：返回 Promise，仅向 localhost/127.0.0.1 POST。
 * - 检测到 ollama：评估态不调用、不下载模型，抛 SEMANTIC_NOT_IMPLEMENTED。
 */
function embed(texts) {
  const s = probe();
  if (!s.available) throwUnavailable(s.reason);
  if (!Array.isArray(texts) || !texts.length) throw new TypeError("embed(texts) 需要非空字符串数组");
  for (const t of texts) if (typeof t !== "string") throw new TypeError("embed(texts) 只接受字符串");

  if (s.provider === "ollama") {
    const err = new Error("SEMANTIC_NOT_IMPLEMENTED：检测到 ollama，但评估态不调用、不下载模型；需人工启用后再实现");
    err.name = "SEMANTIC_NOT_IMPLEMENTED";
    err.code = "SEMANTIC_NOT_IMPLEMENTED";
    throw err;
  }

  const local = isLocalEndpoint((process.env.SEMANTIC_ENDPOINT || "").trim());
  if (!local.ok) throwUnavailable(local.reason);

  // 惰性引入：只有真正走到本地调用分支才加载 http，评估态/unavailable 分支完全不触碰。
  const http = require("node:http");
  const body = JSON.stringify({ model: s.model, input: texts });
  networkAttempts += 1;
  return new Promise((resolve, reject) => {
    const req = http.request(
      local.url,
      {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        timeout: 2000,
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(buf));
          } catch {
            reject(new Error("本地 embedding 返回非 JSON"));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("本地 embedding 超时")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/** 静态评估：部署 / 资源 / 维护成本 vs 预期收益，中文要点。 */
function evaluate() {
  return {
    verdict: "暂缓",
    scale: { notes: 45, approx_kb: 226, basis: "P0/P1 验收口径：45 篇正式 md，约 226KB" },
    costs: {
      deploy: [
        "需在本机常驻一个 embedding 服务（Ollama 或自建 HTTP），并下载 / 维护模型权重",
        "需新增索引构建步骤：向量化 45 篇、持久化向量、增量更新与重建",
      ],
      resources: [
        "常驻内存与磁盘（模型权重通常数百 MB 起）",
        "每次查询的向量计算与相似度检索开销",
      ],
      maintenance: [
        "模型 / 服务版本升级、索引重建、备份与隐私边界复核",
        "多一个故障点：服务挂掉时检索链路要能干净降级回词法检索",
      ],
    },
    benefits: [
      "同义 / 近义表述召回（汉字二元组对改写措辞较敏感）",
      "口语化、长问题的语义匹配理论上更稳",
    ],
    risks: [
      "Vault 含健康与私人内容，任何外传都不可接受；只接受 localhost + upload_allowed=false",
      "语料规模太小，收益难以覆盖部署与维护成本",
    ],
    conclusion: "45 篇 / 约 226KB 规模，全量词法扫描已足够，语义检索暂缓。",
    local_only: true,
    upload_allowed: false,
  };
}

function diagnostics() {
  return { network_attempts: networkAttempts };
}

function main() {
  const cmd = (process.argv[2] || "status").trim();
  if (cmd === "status") {
    const p = probe();
    const e = evaluate();
    console.log(JSON.stringify({ ...p, evaluation: { verdict: e.verdict, conclusion: e.conclusion } }, null, 2));
    return;
  }
  if (cmd === "evaluate" || cmd === "eval") {
    console.log(JSON.stringify(evaluate(), null, 2));
    return;
  }
  console.error("用法: node .scripts/lib/semantic.js status|evaluate");
  process.exit(1);
}

if (require.main === module) main();

module.exports = { probe, embed, evaluate, diagnostics, isLocalEndpoint, LOCAL_HOSTS };
