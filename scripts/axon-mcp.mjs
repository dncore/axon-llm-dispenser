#!/usr/bin/env node
// Axon 调试 MCP 服务器(stdio):把 app 调试模式暴露的本地 HTTP 接口包装成 MCP 工具。
//
// 用法(在 Claude Code / 任意 MCP 客户端里):
//   { "mcpServers": { "axon": { "command": "node", "args": ["<repo>/scripts/axon-mcp.mjs"] } } }
// 环境变量:
//   AXON_DEBUG_URL   默认 http://127.0.0.1:17324
//   AXON_DEBUG_TOKEN 预留(当前接口仅监听 127.0.0.1,不校验 token)
//
// app 侧:header 打开「调试」开关,或在 config.json 里设置 debug.enabled=true。

import readline from "node:readline";

const BASE = (process.env.AXON_DEBUG_URL || "http://127.0.0.1:17324").replace(/\/+$/, "");
const ACTIONS = ["snapshot_agents", "detect_agent", "refresh_models", "get_state", "ping"];

const TOOLS = [
  {
    name: "axon_health",
    description: "检查 Axon 调试接口是否在线(返回 app 版本、端口、可执行动作)。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "axon_config",
    description: "读取 Axon 当前配置(config.json)。默认把 API Key 等凭据替换为掩码;reveal=true 返回原始值。",
    inputSchema: {
      type: "object",
      properties: { reveal: { type: "boolean", description: "返回未脱敏的凭据(默认 false)" } },
    },
  },
  {
    name: "axon_logs",
    description: "读取 Axon 界面底部日志的最近若干行(新的在前)。",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number", description: "最多返回多少行,默认 200,上限 800" } },
    },
  },
  {
    name: "axon_agents",
    description: "读取各 Agent 的配置检测快照(状态、实际/期望 baseUrl、Key 是否一致)。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "axon_action",
    description:
      "触发 Axon 的白名单动作并等待结果:snapshot_agents(刷新 Agent 快照)、detect_agent(检测单个 Agent,需 tool)、refresh_models(重新拉取网关模型)、get_state(当前连接/代理/模型)、ping。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ACTIONS },
        tool: { type: "string", description: "detect_agent 用:claude/codex/dsh/pi/omp/reasonix/opencode/grok/workbuddy/codebuddy/hermes" },
      },
      required: ["action"],
    },
  },
];

async function http(path, init) {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  return body;
}

async function callTool(name, args = {}) {
  switch (name) {
    case "axon_health":
      return await http("/health");
    case "axon_config":
      return await http(`/config${args.reveal ? "?reveal=1" : ""}`);
    case "axon_logs":
      return await http(`/logs?limit=${Math.max(1, Math.min(800, Number(args.limit) || 200))}`);
    case "axon_agents":
      return await http("/agents");
    case "axon_action": {
      const action = String(args.action || "");
      if (!ACTIONS.includes(action)) throw new Error(`不支持的动作 ${action};可用: ${ACTIONS.join(", ")}`);
      const payload = { action, args: {} };
      if (args.tool) payload.args.tool = String(args.tool);
      const { id } = await http("/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        const r = await http(`/action/${encodeURIComponent(id)}`);
        if (r.status === "done") {
          if (!r.ok) throw new Error(`动作失败: ${JSON.stringify(r.result)}`);
          return r.result;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`动作 ${action} 超时(30s):app 可能未运行或调试模式已关闭`);
    }
    default:
      throw new Error(`未知工具 ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result, error) {
  if (error) send({ jsonrpc: "2.0", id, error: { code: -32000, message: String(error) } });
  else send({ jsonrpc: "2.0", id, result });
}

async function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  const { id, method, params } = msg;

  if (method === "initialize") {
    reply(id, {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "axon-debug", version: "1.0.0" },
    });
    return;
  }
  if (method === "notifications/initialized" || !method) return;
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const result = await callTool(name, args);
      reply(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      reply(id, { content: [{ type: "text", text: String(e?.message || e) }], isError: true });
    }
    return;
  }
  if (hasId) reply(id, null, `未知方法 ${method}`);
}

// --print-config:输出可直接粘进 MCP 客户端的配置片段
if (process.argv.includes("--print-config")) {
  const url = new URL(import.meta.url);
  const script = decodeURIComponent(url.pathname);
  process.stdout.write(
    JSON.stringify(
      { mcpServers: { axon: { command: "node", args: [script], env: { AXON_DEBUG_URL: BASE } } } },
      null,
      2,
    ) + "\n",
  );
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  void handle(msg);
});
