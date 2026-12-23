// MCP 工具接入:把网关的网页搜索/抓取写进各 Agent 的 MCP 配置文件。
// 纯函数(文本进/文本出),不做文件 I/O。凭据沿用当前连接的 baseUrl + apiKey:
// 它调用算力平台的 /api/v1/tools/search|fetch(协议与 DeepSeek 官方 Tools API 一致)。
// 搜索服务内置于 Axon 可执行文件(`--mcp-search` 子命令),配置的 command 指向 app 自身,
// 不依赖 Node.js / npm / npx。

import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import {
  applyTextOps,
  blockBodyEnd,
  escapeRegExp,
  findKeyInRegion,
  headerHasInlineContent,
  lineAfter,
  parseJsonc,
  planManagedKeyUpserts,
  trailingBlankStart,
} from "./util";

/** 写入各客户端的 server 名。 */
export const MCP_DEEPSEEK_SERVER = "deepseek-search";
/** 内置搜索 MCP 服务的子命令参数(与 Rust main.rs 的 `--mcp-search` 分支对应)。 */
export const MCP_SEARCH_FLAG = "--mcp-search";
/** 内置文生图 MCP 服务的 server 名(写在各 Agent MCP 配置里,与 deepseek-search 并列)。 */
export const MCP_IMAGE_SERVER = "axon-image";
/** 内置文生图 MCP 服务的子命令参数(与 Rust main.rs 的 `--mcp-image` 分支对应)。 */
export const MCP_IMAGE_FLAG = "--mcp-image";
/** 默认生图模型(网关 /api/v1/images/generations 当前支持 openai/gpt-image-2)。 */
export const IMAGE_MODEL_DEFAULT = "openai/gpt-image-2";

/** 支持写入 MCP 的客户端(dsh 走 cordis.patch.yml 的 insert 补丁;WorkBuddy/CodeBuddy 用 mcp.json)。 */
export type McpFormat = "codex" | "grok" | "claude" | "pi" | "omp" | "opencode" | "hermes" | "dsh" | "workbuddy" | "codebuddy";

export type McpServerSpec = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
};

/** 写入的 MCP 条目(各客户端只差形状,语义完全一致)。
 *  command 指向 app 自身可执行文件,args 固定 `--mcp-search`,由内置服务提供搜索/抓取。 */
export function deepseekSpec(input: { apiKey: string; toolsBase: string; name?: string; exePath: string }): McpServerSpec {
  const base = input.toolsBase.trim().replace(/\/+$/, "");
  const exePath = input.exePath.trim();
  if (!exePath) throw new Error("缺少 Axon 可执行文件路径,无法生成 MCP 配置");
  return {
    name: input.name?.trim() || MCP_DEEPSEEK_SERVER,
    command: exePath,
    args: [MCP_SEARCH_FLAG],
    env: {
      DEEPSEEK_API_KEY: input.apiKey,
      DEEPSEEK_SEARCH_API_BASE_URL: base,
      DEEPSEEK_FETCH_API_BASE_URL: base,
    },
  };
}

/** 去掉末尾斜杠(比对与拼接共用)。 */
export function normBase(u: string): string {
  return u.trim().replace(/\/+$/, "");
}

/**
 * /tools 端点候选(按优先级):
 * 1) baseUrl 后接 /tools —— 平台 OpenAI 兼容入口是 /api/v1,拼出 /api/v1/tools;
 * 2) 退到 origin 的 /api/v1/tools(文档主路径);
 * 3) 退到 origin 的 /v1/tools(文档声明的等价别名)。
 * 实测网关只提供明文 HTTP,所以这里不改协议、不做 https 猜测。
 */
export function toolBaseCandidates(baseUrl: string): string[] {
  const base = normBase(baseUrl);
  if (!base) return [];
  const out: string[] = [];
  const push = (u: string): void => {
    if (u && !out.includes(u)) out.push(u);
  };
  push(`${base}/tools`);
  try {
    const u = new URL(base);
    push(`${u.origin}/api/v1/tools`);
    push(`${u.origin}/v1/tools`);
  } catch {
    // 非绝对 URL:只保留直接拼接的候选
  }
  return out;
}

/** 生图 MCP 条目(与 deepseekSpec 并列):command 指向 app 自身,args 固定 `--mcp-image`,
 *  env 复用当前连接(AXON_IMAGE_API_KEY + AXON_IMAGE_API_BASE_URL,服务实际调用 {base}/images/generations)。 */
export function imageSpec(input: { apiKey: string; imagesBase: string; name?: string; exePath: string }): McpServerSpec {
  const base = input.imagesBase.trim().replace(/\/+$/, "");
  const exePath = input.exePath.trim();
  if (!exePath) throw new Error("缺少 Axon 可执行文件路径,无法生成 MCP 配置");
  return {
    name: input.name?.trim() || MCP_IMAGE_SERVER,
    command: exePath,
    args: [MCP_IMAGE_FLAG],
    env: {
      AXON_IMAGE_API_KEY: input.apiKey,
      AXON_IMAGE_API_BASE_URL: base,
    },
  };
}

/**
 * 生图端点 base 候选(按优先级):baseUrl 原样(OpenAI 兼容入口,.../api/v1 → {base}/images/generations),
 * 退到 origin 的 /api/v1 与 /v1。与 toolBaseCandidates 平行(只是没有 /tools 后缀)。
 */
export function imageBaseCandidates(baseUrl: string): string[] {
  const base = normBase(baseUrl);
  if (!base) return [];
  const out: string[] = [];
  const push = (u: string): void => {
    if (u && !out.includes(u)) out.push(u);
  };
  push(base);
  try {
    const u = new URL(base);
    push(`${u.origin}/api/v1`);
    push(`${u.origin}/v1`);
  } catch {
    // 非绝对 URL:只保留直接拼接的候选
  }
  return out;
}

// ---------------------------------------------------------------------------
// TOML(Codex / Grok):[mcp_servers.<name>] + [mcp_servers.<name>.env]
// ---------------------------------------------------------------------------

function tomlString(v: string): string {
  return JSON.stringify(v);
}

/** 裸键只在 [A-Za-z0-9_-] 内安全;其余(含点号/空格)必须加引号。 */
function tomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

/** 块尾:下一个非本表的 `[` 表头;返回行号(不含尾部空行)。 */
function tomlBlockEnd(lines: string[], headerIdx: number, prefix: string): number {
  let end = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith("[") && !t.startsWith(prefix)) {
      end = i;
      break;
    }
  }
  while (end > headerIdx + 1 && lines[end - 1].trim() === "") end--;
  return end;
}

export function patchTomlMcp(
  text: string,
  spec: McpServerSpec,
  startupTimeoutSec?: number,
  toolTimeoutSec?: number,
): { text: string; changes: string[] } {
  const key = tomlKey(spec.name);
  const header = `[mcp_servers.${key}]`;
  const block: string[] = [header, `command = ${tomlString(spec.command)}`];
  block.push(`args = [${spec.args.map(tomlString).join(", ")}]`);
  if (startupTimeoutSec && startupTimeoutSec > 0) block.push(`startup_timeout_sec = ${startupTimeoutSec}`);
  if (toolTimeoutSec && toolTimeoutSec > 0) block.push(`tool_timeout_sec = ${toolTimeoutSec}`);
  block.push("", `[mcp_servers.${key}.env]`);
  for (const [k, v] of Object.entries(spec.env)) {
    if (!v) continue;
    block.push(`${tomlKey(k)} = ${tomlString(v)}`);
  }

  const lines = text.split("\n");
  const headerIdx = lines.findIndex((l) => l.trim() === header);
  if (headerIdx === -1) {
    const head = text.replace(/\s+$/, "");
    const next = head.length === 0 ? `${block.join("\n")}\n` : `${head}\n\n${block.join("\n")}\n`;
    return { text: next, changes: [`新增 ${header}(内置服务 + env)`] };
  }
  const prefix = `[mcp_servers.${key}`;
  const end = tomlBlockEnd(lines, headerIdx, prefix);
  const next = [...lines.slice(0, headerIdx), ...block, ...lines.slice(end)].join("\n");
  return { text: next, changes: [`更新 ${header}(内置服务 + env)`] };
}

function readTomlMcp(text: string, name: string): McpServerSpec | null {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const servers = doc.mcp_servers;
  if (!servers || typeof servers !== "object") return null;
  return asSpec((servers as Record<string, unknown>)[name]);
}

function removeTomlMcp(text: string, name: string): { text: string; changes: string[] } {
  const key = tomlKey(name);
  const header = `[mcp_servers.${key}]`;
  const lines = text.split("\n");
  const headerIdx = lines.findIndex((l) => l.trim() === header);
  if (headerIdx === -1) return { text, changes: [] };
  const end = tomlBlockEnd(lines, headerIdx, `[mcp_servers.${key}`);
  // 连同前面的一个空行一起删,避免留下双空行
  const start = headerIdx > 0 && lines[headerIdx - 1].trim() === "" ? headerIdx - 1 : headerIdx;
  const next = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
  return { text: next.replace(/\s+$/, "\n"), changes: [`移除 ${header}`] };
}

// ---------------------------------------------------------------------------
// JSON(Claude / Pi / omp / OpenCode)
// ---------------------------------------------------------------------------

type JsonKind = "claude" | "pi" | "omp" | "opencode" | "workbuddy" | "codebuddy";

function parseJsonDoc(text: string, label: string): Record<string, unknown> {
  if (!text.trim()) return {};
  const doc = parseJsonc<unknown>(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${label} 顶层必须是对象`);
  return doc as Record<string, unknown>;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asSpec(v: unknown): McpServerSpec | null {
  const o = asRecord(v);
  if (!o || typeof o.command !== "string" || !o.command) return null;
  const args = Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === "string") : [];
  const env = asRecord(o.env) ?? asRecord(o.environment);
  const envOut: Record<string, string> = {};
  for (const [k, val] of Object.entries(env ?? {})) {
    if (typeof val === "string") envOut[k] = val;
  }
  return { name: "", command: o.command, args, env: envOut };
}

/** 按客户端形状写入;已存在条目只覆盖本工具管理的字段,其它键(cwd/headers 等)原样保留。 */
export function patchJsonMcp(
  text: string,
  spec: McpServerSpec,
  kind: JsonKind,
): { text: string; changes: string[] } {
  const doc = parseJsonDoc(text, LABELS[kind]);

  if (kind === "opencode") {
    const mcp = (asRecord(doc.mcp) ?? {}) as Record<string, unknown>;
    const existing = asRecord(mcp[spec.name]) ?? {};
    mcp[spec.name] = {
      ...existing,
      type: "local",
      command: [spec.command, ...spec.args],
      environment: { ...spec.env },
      enabled: true,
    };
    doc.mcp = mcp;
    return { text: `${JSON.stringify(doc, null, 2)}\n`, changes: [`mcp.${spec.name}(type=local)`] };
  }

  const servers = (asRecord(doc.mcpServers) ?? {}) as Record<string, unknown>;
  const existing = asRecord(servers[spec.name]) ?? {};
  servers[spec.name] = {
    ...existing,
    // WorkBuddy / CodeBuddy 与 omp 一样要求显式 type=stdio
    ...(kind === "omp" || kind === "workbuddy" || kind === "codebuddy" ? { type: "stdio" } : {}),
    command: spec.command,
    args: [...spec.args],
    env: { ...spec.env },
  };
  doc.mcpServers = servers;
  return { text: `${JSON.stringify(doc, null, 2)}\n`, changes: [`mcpServers.${spec.name}(${kind})`] };
}

const LABELS: Record<JsonKind | McpFormat, string> = {
  claude: "~/.claude.json",
  pi: "~/.pi/agent/mcp.json",
  omp: "~/.omp/agent/mcp.json",
  opencode: "opencode.json",
  codex: "config.toml",
  grok: "config.toml",
  hermes: "config.yaml",
  dsh: "cordis.patch.yml",
  workbuddy: "~/.workbuddy/mcp.json",
  codebuddy: "~/.codebuddy/.mcp.json",
};

function readJsonMcp(text: string, name: string, kind: JsonKind): McpServerSpec | null {
  let doc: Record<string, unknown>;
  try {
    doc = parseJsonDoc(text, LABELS[kind]);
  } catch {
    return null;
  }
  const bag = asRecord(kind === "opencode" ? doc.mcp : doc.mcpServers);
  if (!bag) return null;
  const raw = asRecord(bag[name]);
  if (!raw) return null;
  if (kind === "opencode") {
    const cmd = raw.command;
    const full = Array.isArray(cmd) ? cmd.filter((c): c is string => typeof c === "string") : [];
    if (full.length === 0) return null;
    return asSpec({ command: full[0], args: full.slice(1), env: asRecord(raw.environment) ?? {} });
  }
  return asSpec(raw);
}

function removeJsonMcp(text: string, name: string, kind: JsonKind): { text: string; changes: string[] } {
  const doc = parseJsonDoc(text, LABELS[kind]);
  const key = kind === "opencode" ? "mcp" : "mcpServers";
  const bag = asRecord(doc[key]);
  if (!bag || !(name in bag)) return { text, changes: [] };
  delete bag[name];
  return { text: `${JSON.stringify(doc, null, 2)}\n`, changes: [`移除 ${key}.${name}`] };
}

// ---------------------------------------------------------------------------
// YAML(Hermes):mcp_servers.<name>
// ---------------------------------------------------------------------------

export function patchYamlMcp(text: string, spec: McpServerSpec): { text: string; changes: string[] } {
  const entry = [
    `  ${spec.name}:`,
    `    command: ${JSON.stringify(spec.command)}`,
    `    args:`,
    ...spec.args.map((a) => `      - ${JSON.stringify(a)}`),
    `    env:`,
    ...Object.entries(spec.env)
      .filter(([, v]) => v)
      .map(([k, v]) => `      ${k}: ${JSON.stringify(v)}`),
  ];

  const root = findKeyInRegion(text, 0, text.length, "mcp_servers", 0);
  if (!root) {
    const head = text.replace(/\s+$/, "");
    const block = ["mcp_servers:", ...entry].join("\n");
    const next = head.length === 0 ? `${block}\n` : `${head}\n\n${block}\n`;
    return { text: next, changes: [`新增 mcp_servers.${spec.name}`] };
  }
  if (headerHasInlineContent(text, root.start, root.end)) {
    const inline = text.slice(root.start, root.end).split(":").slice(1).join(":").trim();
    // 只接受空 flow 映射(mcp_servers: {});有内容时不能整行替换(会丢用户数据),要求手改
    if (inline.replace(/#.*$/, "").trim() !== "{}") {
      throw new Error("config.yaml 的 mcp_servers 是行内写法,请先改成块写法(每项独立缩进)再写入");
    }
    const body = ["mcp_servers:", ...entry].join("\n");
    return { text: ensureTrailingNewline(`${text.slice(0, root.start)}${body}${text.slice(root.end)}`), changes: [`改写 mcp_servers(flow → block)`] };
  }
  const bodyStart = lineAfter(text, root.end);
  const bodyEnd = blockBodyEnd(text, bodyStart, 0, text.length);
  const ops = planManagedKeyUpserts(text, { start: bodyStart, end: bodyEnd }, {
    separator: ":",
    indent: 2,
    keys: [{ key: spec.name, block: true, lines: entry }],
  });
  return { text: applyTextOps(text, ops), changes: [`mcp_servers.${spec.name}`] };
}

function ensureTrailingNewline(s: string): string {
  return s.endsWith("\n") ? s : `${s}\n`;
}

function readYamlMcp(text: string, name: string): McpServerSpec | null {
  if (!text.trim()) return null;
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  const servers = asRecord(asRecord(doc)?.mcp_servers);
  if (!servers) return null;
  return asSpec(servers[name]);
}

function removeYamlMcp(text: string, name: string): { text: string; changes: string[] } {
  const root = findKeyInRegion(text, 0, text.length, "mcp_servers", 0);
  if (!root) return { text, changes: [] };
  const bodyStart = lineAfter(text, root.end);
  const bodyEnd = blockBodyEnd(text, bodyStart, 0, text.length);
  const ops = planManagedKeyUpserts(text, { start: bodyStart, end: bodyEnd }, {
    separator: ":",
    indent: 2,
    keys: [{ key: name, block: true, lines: null }],
  });
  if (ops.length === 0) return { text, changes: [] };
  return { text: applyTextOps(text, ops), changes: [`移除 mcp_servers.${name}`] };
}

// ---------------------------------------------------------------------------
// YAML 补丁层(dsh ~/.dsh/cordis.patch.yml):- insert: 下挂 dsh-mcp-client 实例
//
// dsh 的 MCP 走官方组合层:在 patch 文件里 insert 一个 @deepseek-ai/dsh-mcp-client
// 插件实例。该文件同时载有用户的其它补丁与注释,所以只做列表项级的文本增删,
// 写完再用 YAML 解析校验;provider 写入仍走 settings.yaml,不受影响。
// ---------------------------------------------------------------------------

const DSH_MCP_PLUGIN = "@deepseek-ai/dsh-mcp-client";

/** dsh 补丁层里每个 server 对应一个 dsh-mcp-client 实例;id 按 server 名派生(deepseek-search-mcp / axon-image-mcp)。 */
function dshMcpId(name: string): string {
  return `${name}-mcp`;
}

function dshItemLines(spec: McpServerSpec, indent: number): string[] {
  const i = " ".repeat(indent);
  const b = `${i}  `;
  const c = `${i}    `;
  const lines = [
    `${i}- id: ${dshMcpId(spec.name)}`,
    `${b}name: '${DSH_MCP_PLUGIN}'`,
    `${b}config:`,
    `${c}serverName: ${spec.name}`,
    `${c}transport: stdio`,
    `${c}command: ${JSON.stringify(spec.command)}`,
    `${c}args:`,
    ...spec.args.map((a) => `${c}  - ${JSON.stringify(a)}`),
    `${c}env:`,
    ...Object.entries(spec.env)
      .filter(([, v]) => v)
      .map(([k, v]) => `${c}  ${k}: ${JSON.stringify(v)}`),
  ];
  return lines;
}

/** 顶层 `- insert:` 块:起始行、块体范围、子项缩进。 */
function findInsertBlock(text: string): { start: number; bodyStart: number; bodyEnd: number; childIndent: number } | null {
  const m = /^- insert:[ \t]*(?:#.*)?$/m.exec(text);
  if (!m || m.index === undefined) return null;
  const start = m.index;
  const bodyStart = lineAfter(text, start + m[0].length);
  // 块体:下一个顶层 `- ` 项或 EOF
  const rest = text.slice(bodyStart);
  const next = /^- /m.exec(rest);
  const bodyEnd = next && next.index !== undefined ? bodyStart + next.index : text.length;
  const firstChild = /^([ \t]+)- /m.exec(text.slice(bodyStart, bodyEnd));
  return { start, bodyStart, bodyEnd, childIndent: firstChild ? firstChild[1].length : 4 };
}

/** 解析校验:文档能解析,且确实含我们的 dsh-mcp-client 实例。 */
function assertDshDocOk(text: string): void {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new Error(`dsh 补丁层写入后不是合法 YAML(${e instanceof Error ? e.message : e})`);
  }
  if (!Array.isArray(doc)) throw new Error("dsh 补丁层顶层不是列表,已中止写入");
  const found = doc.some((item) => {
    const o = asRecord(item);
    if (!o) return false;
    if (o.name === DSH_MCP_PLUGIN) return true;
    const ins = o.insert;
    return Array.isArray(ins) && ins.some((x) => asRecord(x)?.name === DSH_MCP_PLUGIN);
  });
  if (!found) throw new Error("dsh 补丁层写入后找不到 dsh-mcp-client 实例,已中止写入");
}

export function patchDshMcp(text: string, spec: McpServerSpec): { text: string; changes: string[] } {
  const id = dshMcpId(spec.name);
  const entryRe = new RegExp(`^([ \\t]*)-[ \\t]+id:[ \\t]*["']?${escapeRegExp(id)}["']?[ \\t]*$`, "m");
  const found = entryRe.exec(text);
  if (found && found.index !== undefined) {
    // 原位替换已有实例(保留尾部空行与其它补丁)
    const start = found.index;
    const indent = found[1].length;
    const afterHeader = start + found[0].length;
    const end = blockBodyEnd(text, lineAfter(text, afterHeader), indent, text.length);
    const coreEnd = trailingBlankStart(text, lineAfter(text, afterHeader), end);
    const next = applyTextOps(text, [{ start, end: coreEnd, replacement: `${dshItemLines(spec, indent).join("\n")}\n` }]);
    assertDshDocOk(next);
    return { text: next, changes: [`更新 - id: ${id}`] };
  }

  const insert = findInsertBlock(text);
  let next: string;
  if (insert) {
    // 追加到已有 - insert: 块的末尾(子项缩进跟随现有项)
    const coreEnd = trailingBlankStart(text, insert.bodyStart, insert.bodyEnd);
    const lines = dshItemLines(spec, insert.childIndent);
    const prefix = coreEnd > insert.bodyStart && !text.slice(insert.bodyStart, coreEnd).endsWith("\n") ? "\n" : "";
    next = applyTextOps(text, [{ start: coreEnd, end: coreEnd, replacement: `${prefix}${lines.join("\n")}\n` }]);
  } else {
    const head = text.replace(/\s+$/, "");
    const block = ["- insert:", ...dshItemLines(spec, 4)].join("\n");
    next = head.length === 0 ? `${block}\n` : `${head}\n\n${block}\n`;
  }
  assertDshDocOk(next);
  return { text: next, changes: [`insert @deepseek-ai/dsh-mcp-client(${id})`] };
}

function readDshMcp(text: string, name: string): McpServerSpec | null {
  if (!text.trim()) return null;
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  if (!Array.isArray(doc)) return null;
  const items: unknown[] = [];
  for (const item of doc) {
    const o = asRecord(item);
    if (!o) continue;
    if (o.name === DSH_MCP_PLUGIN) items.push(o);
    if (Array.isArray(o.insert)) items.push(...o.insert);
  }
  for (const item of items) {
    const o = asRecord(item);
    if (!o || o.name !== DSH_MCP_PLUGIN) continue;
    const cfg = asRecord(o.config);
    if (!cfg || cfg.serverName !== name) continue;
    return asSpec({ command: cfg.command, args: cfg.args, env: asRecord(cfg.env) ?? {} });
  }
  return null;
}

function removeDshMcp(text: string, name: string): { text: string; changes: string[] } {
  const id = dshMcpId(name);
  const entryRe = new RegExp(`^([ \\t]*)-[ \\t]+id:[ \\t]*["']?${escapeRegExp(id)}["']?[ \\t]*$`, "m");
  const found = entryRe.exec(text);
  if (!found || found.index === undefined) return { text, changes: [] };
  const start = found.index;
  const indent = found[1].length;
  const bodyStart = lineAfter(text, start + found[0].length);
  const end = blockBodyEnd(text, bodyStart, indent, text.length);
  const coreEnd = trailingBlankStart(text, bodyStart, end);
  let next = applyTextOps(text, [{ start, end: coreEnd, replacement: "" }]);

  // insert 块空了(只剩表头)就一并删掉,避免留下 `- insert:`(null)让 dsh 解析报错
  const insert = findInsertBlock(next);
  if (insert && !/^[ \t]*- /m.test(next.slice(insert.bodyStart, insert.bodyEnd))) {
    next = applyTextOps(next, [{ start: insert.start, end: insert.bodyEnd, replacement: "" }]).replace(/\n{3,}/g, "\n\n");
  }
  return { text: next.replace(/\s+$/, "\n"), changes: [`移除 - id: ${id}`] };
}

// ---------------------------------------------------------------------------
// 统一入口
// ---------------------------------------------------------------------------

export function patchMcp(
  text: string,
  spec: McpServerSpec,
  format: McpFormat,
  opts?: { toolTimeoutSec?: number },
): { text: string; changes: string[] } {
  switch (format) {
    case "codex":
    case "grok":
      // 给足启动超时:首次拉起内置服务 + 冷启动环境也从容;生图可设更长的工具超时(生成耗时几十秒)。
      return patchTomlMcp(text, spec, 120, opts?.toolTimeoutSec);
    case "claude":
    case "pi":
    case "omp":
    case "opencode":
    case "workbuddy":
    case "codebuddy":
      return patchJsonMcp(text, spec, format);
    case "hermes":
      return patchYamlMcp(text, spec);
    case "dsh":
      return patchDshMcp(text, spec);
  }
}

export function readMcpEntry(text: string, name: string, format: McpFormat): McpServerSpec | null {
  switch (format) {
    case "codex":
    case "grok":
      return readTomlMcp(text, name);
    case "claude":
    case "pi":
    case "omp":
    case "opencode":
    case "workbuddy":
    case "codebuddy":
      return readJsonMcp(text, name, format);
    case "hermes":
      return readYamlMcp(text, name);
    case "dsh":
      return readDshMcp(text, name);
  }
}

export function removeMcpEntry(text: string, name: string, format: McpFormat): { text: string; changes: string[] } {
  switch (format) {
    case "codex":
    case "grok":
      return removeTomlMcp(text, name);
    case "claude":
    case "pi":
    case "omp":
    case "opencode":
    case "workbuddy":
    case "codebuddy":
      return removeJsonMcp(text, name, format);
    case "hermes":
      return removeYamlMcp(text, name);
    case "dsh":
      return removeDshMcp(text, name);
  }
}

export type McpEntryCheck = {
  state: "ok" | "stale" | "missing";
  /** 文件里实际写入的 base(展示用)。 */
  base: string | null;
  /** 第一处不一致(展示用)。 */
  detail: string;
};

/**
 * 比对文件里的条目与期望值。
 * base 只要求命中任一候选(写入时探测成功的那条可能不是第一条)——
 * 否则「探测到别名端点」会被自己的检测判成待更新。
 */
export function checkMcpEntry(entry: McpServerSpec | null, want: McpServerSpec, bases: string[]): McpEntryCheck {
  if (!entry) return { state: "missing", base: null, detail: "未写入" };
  const base = entry.env.DEEPSEEK_FETCH_API_BASE_URL || entry.env.DEEPSEEK_SEARCH_API_BASE_URL || null;
  if (entry.command !== want.command) {
    return { state: "stale", base, detail: `command = ${entry.command}(期望 ${want.command})` };
  }
  if (entry.args.join(" ") !== want.args.join(" ")) {
    return { state: "stale", base, detail: `args = ${entry.args.join(" ") || "(空)"}` };
  }
  if (entry.env.DEEPSEEK_API_KEY !== want.env.DEEPSEEK_API_KEY) {
    return { state: "stale", base, detail: "API Key 与当前连接不一致" };
  }
  const normalized = (bases.length > 0 ? bases : [want.env.DEEPSEEK_SEARCH_API_BASE_URL]).map(normBase);
  if (!base || !normalized.includes(normBase(base))) {
    return { state: "stale", base, detail: `端点 ${base ?? "(空)"} 不是当前网关的工具端点` };
  }
  return { state: "ok", base, detail: "与当前连接一致" };
}

/** 比对文件里的生图条目(axon-image)与期望值;语义与 checkMcpEntry 相同。 */
export function checkImageEntry(entry: McpServerSpec | null, want: McpServerSpec, bases: string[]): McpEntryCheck {
  if (!entry) return { state: "missing", base: null, detail: "未写入" };
  const base = entry.env.AXON_IMAGE_API_BASE_URL || null;
  if (entry.command !== want.command) {
    return { state: "stale", base, detail: `command = ${entry.command}(期望 ${want.command})` };
  }
  if (entry.args.join(" ") !== want.args.join(" ")) {
    return { state: "stale", base, detail: `args = ${entry.args.join(" ") || "(空)"}` };
  }
  if (entry.env.AXON_IMAGE_API_KEY !== want.env.AXON_IMAGE_API_KEY) {
    return { state: "stale", base, detail: "API Key 与当前连接不一致" };
  }
  const normalized = (bases.length > 0 ? bases : [want.env.AXON_IMAGE_API_BASE_URL]).map(normBase);
  if (!base || !normalized.includes(normBase(base))) {
    return { state: "stale", base, detail: `端点 ${base ?? "(空)"} 不是当前网关的生图端点` };
  }
  return { state: "ok", base, detail: "与当前连接一致" };
}
