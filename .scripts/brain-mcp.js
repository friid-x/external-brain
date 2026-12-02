#!/usr/bin/env node
"use strict";

/**
 * brain-mcp.js —— 与 mcp-probe.js 同入口的别名（单一实现，不复制逻辑）。
 *
 * 连接器接入：
 *   命令：node
 *   参数：<本脚本绝对路径>
 *
 * 工具集、JSON-RPC 协议、双帧解析与 --once 行为全部复用 mcp-probe.js；
 * 本文件只做入口转发，避免两份逻辑漂移。
 */

const probe = require("./mcp-probe");

if (require.main === module) {
  probe.startStdio();
}

module.exports = probe;
