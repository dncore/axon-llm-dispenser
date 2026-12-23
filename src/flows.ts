// 高层编排:把 core/ 纯逻辑 + bridge/ I/O 组合成用户可触发的流程。

import * as bridge from "./bridge";
import { AGENT_CLIS } from "./core/agents";
import { buildResolvedModels, deriveKeyRef, gatewayOverlayFor, gatewayThinkingDisabled, isDeepseekModel, type ResolvedModel } from "./core/models";
import { escapeRegExp, generateToken, jsonStrictness, maskToken, parseJsonc, timestamp, type JsonStrictness } from "./core/util";
import { BACKUP_KEEP_AUTO, pickStaleAutoBackups } from "./core/backup";
import { patchCodexConfigToml, patchCodexCatalog, patchCodexProviderBaseUrl, codexCatalogPlan, removeModelProviderSections, parseCodexStatus, detectCodexAppliedMode, planCodexListed, codexProxyBaseUrl, codexProxyNeeded, CODX_PROXY_CONVERT_PATTERN, CODX_PROXY_DEFAULT_PORT, CODX_MAX_LISTED_MODELS, type CodexListedPlan } from "./core/codex";
import { patchReasonixProvider, patchReasonixModels, patchReasonixServeAuth, parseReasonixStatus } from "./core/reasonix";
import { patchGrokConfigToml, patchGrokModels, parseGrokStatus } from "./core/grok";
import { patchDshProvider, patchDshProviderModels, patchDshDefaultModel, removeDshOtherProviders, upsertDshCredentialYaml, parseDshStatus, type DshModelEntry } from "./core/dsh";
import { patchOpenCodeConfig, patchOpenCodeModels, patchOpenCodeAuth, parseOpenCodeStatus } from "./core/opencode";
import { chatCompletionsUrl, extractBuddyProvider, parseBuddyStatus, patchBuddyModelList, patchBuddyModels, type BuddyKind } from "./core/buddy";
import { extractHermesProvider, parseHermesStatus, patchHermesConfig, patchHermesModelList } from "./core/hermes";
import { modelsFromBuddyModels, modelsFromClaudeSettings, modelsFromCodexCatalog, modelsFromDshConfig, modelsFromGrokConfig, modelsFromOpenCodeConfig, modelsFromPiModels, modelsFromReasonixConfig, modelsFromYamlProvider, type AgentModel } from "./core/agent-models";
import { patchOmpModelsYml, patchOmpModelsList, patchOmpConfigYml, parseOmpStatus, ompBaseUrl } from "./core/omp";
import { resolvedCodexBaseUrlSource } from "./core/appconfig";
import { inventoryFor, removeProviders, setActiveProviderInTexts, INVENTORY_LABELS, INVENTORY_TOOLS, type AgentInventory, type InventoryTexts } from "./core/provider-inventory";
import {
  MCP_DEEPSEEK_SERVER,
  MCP_IMAGE_SERVER,
  checkImageEntry,
  checkMcpEntry,
  deepseekSpec,
  imageBaseCandidates,
  imageSpec,
  patchMcp,
  readMcpEntry,
  removeMcpEntry,
  toolBaseCandidates,
  type McpEntryCheck,
  type McpFormat,
  type McpServerSpec,
} from "./core/mcp";
import {
  compareAgentConfig,
  normUrl,
  extractClaudeProvider,
  extractCodexProvider,
  extractDshProvider,
  extractGrokProvider,
  extractOmpProvider,
  extractPiProvider,
  extractReasonixProvider,
  extractOpenCodeProvider,
  applyClaudeJsonStrictness,
  type AgentConfigCheck,
} from "./core/agent-config";

export type FlowResult = {
  changes: string[];
  lines: string[];
};

type WriteResult = { path: string; backup?: string; backupSkipped?: boolean };

/** 写入结果里的备份说明行:未新建备份时说明原因(当前内容为本 app 上次写入),避免误以为没有保护。 */
function backupLine(w: WriteResult | null | undefined): string | null {
  if (!w) return null;
  if (w.backup) return `备份: ${w.backup}`;
  if (w.backupSkipped) return "未新建备份: 当前内容为本 app 上次写入(已有备份仍保留;文件被外部改动过才会再备份)";
  return null;
}

/** 备份说明行(单行,供「xx 已更新(…)」拼接用)。 */
function backupSuffix(w: WriteResult): string {
  if (w.backup) return `,备份: ${w.backup}`;
  if (w.backupSkipped) return ",未新建备份(内容同上次本 app 写入)";
  return "";
}

/** 默认模型选择:配置的优先;否则优先网关内常见的 deepseek-v4-flash,再退回第一个。 */
export function pickDefaultModel(modelIds: string[], configured?: string): string {
  if (configured) return configured;
  // 自动挑默认模型时跳过「被网关兼容层强制关思考」的模型(gpt-6-luna 这类):
  // 它们在带工具的 agent 循环里等于纯无思考模型,当默认会静默降低质量。
  // 只影响自动挑选;用户显式配置的默认模型(上一行的 configured)一概不动。
  const usable = modelIds.filter((id) => !gatewayThinkingDisabled(id));
  if (usable.includes("deepseek-v4-flash")) return "deepseek-v4-flash";
  // 全部模型都被关思考(极端情况)时仍退回原列表,不返回空串。
  return usable[0] ?? modelIds[0] ?? "";
}

export async function testConnection(baseUrl: string, apiKey: string): Promise<bridge.ModelInfo[]> {
  return await bridge.fetchModels(baseUrl, apiKey);
}

/** 检测 agent CLI 安装位置:先 PATH,再各官方安装方式的常见目录。 */
export async function detectAgentCli(tool: string): Promise<string | null> {
  const info = AGENT_CLIS[tool];
  if (!info) return await bridge.detectCli(tool);
  return await bridge.detectCliIn(info.bin, info.dirs);
}

/** 按当前网关配置推导某 agent 期望写入的 baseUrl(Codex 代理开关、Claude Anthropic 端点、omp 去 /v1)。 */
export async function expectedBaseUrlFor(tool: string, cfg: bridge.AppConfig): Promise<string> {
  switch (tool) {
    case "claude": {
      if (cfg.claudeProxy?.enabled) return await claudeProxyUrlFor(cfg);
      return cfg.anthropicBaseUrl || (cfg.baseUrl ? deriveAnthropicUrl(cfg.baseUrl) : "");
    }
    case "codex": {
      // ChatGPT 兼容端点仅用于 Codex:显式选用(或已配置且未选 Base URL)时直连该端点。
      if (cfg.codexAccount !== "official" && resolvedCodexBaseUrlSource(cfg) === "chatgpt") return cfg.chatgptBaseUrl.trim();
      if (!(cfg.codexProxy?.enabled ?? true)) return cfg.baseUrl;
      let codexHost = "localhost";
      try {
        const p = await bridge.proxyStatus();
        if (p.running && p.codexHost) codexHost = p.codexHost;
      } catch {
        // 状态不可得时用默认 localhost
      }
      return codexProxyBaseUrl(cfg.codexProxy?.port ?? CODX_PROXY_DEFAULT_PORT, codexHost);
    }
    case "omp":
      return ompBaseUrl(cfg.baseUrl);
    default:
      return cfg.baseUrl;
  }
}

/** Claude 代理的 base URL(按实际运行主机;未运行时 localhost)。 */
async function claudeProxyUrlFor(cfg: bridge.AppConfig): Promise<string> {
  const port = cfg.claudeProxy?.port ?? CLAUDE_PROXY_DEFAULT_PORT;
  let host = "localhost";
  try {
    const p = await bridge.claudeProxyStatus();
    if (p.running && p.host) host = p.host;
  } catch {
    // 状态不可得时用默认 localhost
  }
  return claudeProxyBaseUrl(port, host);
}

/** 按开关拉起 Claude 转换代理;返回应写入 ANTHROPIC_BASE_URL 的地址(未启用返回 null)。 */
export async function ensureClaudeProxy(cfg: bridge.AppConfig): Promise<string | null> {
  if (!cfg.claudeProxy?.enabled || !cfg.baseUrl) return null;
  const home = await bridge.homeDir();
  const settingsPath = await bridge.joinPath(home, ".claude", "settings.json");
  const st = await bridge.claudeProxyStart(cfg.claudeProxy.port ?? CLAUDE_PROXY_DEFAULT_PORT, cfg.baseUrl, settingsPath);
  return claudeProxyBaseUrl(st.port, st.host);
}

/** 检测某 agent 的配置文件里是否存在本 app 写入、且 baseUrl/Key 一致的 provider。 */
export async function detectAgentConfig(tool: string, cfg: bridge.AppConfig): Promise<AgentConfigCheck> {
  const home = await bridge.homeDir();
  const codexH = await bridge.codexHome();
  const reasonixH = await bridge.reasonixHome();
  const dshH = await bridge.dshHome();
  const claudeH = await bridge.joinPath(home, ".claude");
  const piH = await bridge.joinPath(home, ".pi", "agent");
  const ompH = await bridge.joinPath(home, ".omp", "agent");
  const wantUrl = await expectedBaseUrlFor(tool, cfg);
  let found;
  let claudeStrict: JsonStrictness | null = null;
  switch (tool) {
    case "claude": {
      const settingsPath = await bridge.joinPath(claudeH, "settings.json");
      const settingsText = await bridge.readFileOrEmpty(settingsPath);
      found = extractClaudeProvider(settingsText);
      // Claude Code 只认严格 JSON:容错解析能读 ≠ Claude 能读
      claudeStrict = jsonStrictness(settingsText);
      break;
    }
    case "codex": {
      const configPath = await bridge.joinPath(codexH, "config.toml");
      const cfgText = await bridge.readFileOrEmpty(configPath);
      const applied = detectCodexAppliedMode(cfgText, cfg.provider);
      if (applied === "official") {
        if (cfg.codexAccount === "official") {
          return { state: "ok", baseUrl: null, expectedBaseUrl: null, keyMatches: true, mode: "official" };
        }
        return { state: "stale", baseUrl: null, expectedBaseUrl: wantUrl, keyMatches: false, mode: "official" };
      }
      found = extractCodexProvider(cfgText, cfg.provider);
      if (cfg.codexAccount === "official") {
        return { state: applied === "custom" ? "stale" : "missing", baseUrl: found.baseUrl, expectedBaseUrl: null, keyMatches: false, mode: applied };
      }
      const check = compareAgentConfig({ baseUrl: wantUrl, apiKey: cfg.apiKey }, found);
      return { ...check, mode: applied };
    }
    case "reasonix": {
      const configPath = await bridge.joinPath(reasonixH, "config.toml");
      const envPath = await bridge.joinPath(reasonixH, ".env");
      found = extractReasonixProvider(await bridge.readFileOrEmpty(configPath), await bridge.readFileOrEmpty(envPath), cfg.provider);
      break;
    }
    case "dsh": {
      const cfgFile = await readDshConfig();
      const credPath = await bridge.joinPath(dshH, ".credentials.yaml");
      found = extractDshProvider(cfgFile.text, await bridge.readFileOrEmpty(credPath), cfg.provider);
      // .credentials.yaml 存的是引用(user_…),读不到明文:视为凭据已配置,按当前 Key 比对
      if (found.baseUrl && found.apiKey && /^user_/.test(found.apiKey)) found.apiKey = cfg.apiKey;
      break;
    }
    case "grok": {
      const grokH = await bridge.grokHome();
      const configPath = await bridge.joinPath(grokH, "config.toml");
      found = extractGrokProvider(await bridge.readFileOrEmpty(configPath), cfg.provider);
      break;
    }
    case "workbuddy":
    case "codebuddy": {
      const modelsPath = await buddyModelsPath(tool as BuddyKind);
      found = extractBuddyProvider(await bridge.readFileOrEmpty(modelsPath), buddyVendor(cfg));
      break;
    }
    case "hermes": {
      const configPath = await bridge.joinPath(await bridge.hermesHome(), "config.yaml");
      found = extractHermesProvider(await bridge.readFileOrEmpty(configPath), cfg.provider);
      break;
    }
    case "pi": {
      const modelsPath = await bridge.joinPath(piH, "models.json");
      found = extractPiProvider(await bridge.readFileOrEmpty(modelsPath), cfg.provider);
      // pi-agent-dispenser 把自定义网关写在自己的 custom-providers.json 里(不在 Pi 的 models.json):
      // provider 名可能不同,按 baseUrl 与当前连接比对(同名 provider 则直接认)
      if (found.baseUrl === null) {
        const plugin = await readPiPluginProvider();
        if (plugin && (plugin.name === cfg.provider || normUrl(plugin.baseUrl) === normUrl(wantUrl))) {
          found = { baseUrl: plugin.baseUrl, apiKey: plugin.apiKey || null };
        }
      }
      break;
    }
    case "opencode": {
      const home = await bridge.opencodeHome();
      const dataHome = await bridge.opencodeDataHome();
      const configPath = await bridge.joinPath(home, "opencode.json");
      const authPath = await bridge.joinPath(dataHome, "auth.json");
      found = extractOpenCodeProvider(await bridge.readFileOrEmpty(configPath), await bridge.readFileOrEmpty(authPath), cfg.provider);
      break;
    }
    case "omp": {
      const modelsPath = await bridge.joinPath(ompH, "models.yml");
      found = extractOmpProvider(await bridge.readFileOrEmpty(modelsPath), cfg.provider);
      break;
    }
    default:
      return { state: "missing", baseUrl: null, expectedBaseUrl: null, keyMatches: false };
  }
  const check = compareAgentConfig({ baseUrl: wantUrl, apiKey: cfg.apiKey }, found);
  return tool === "claude" && claudeStrict ? applyClaudeJsonStrictness(check, claudeStrict) : check;
}

type InventorySources = {
  texts: InventoryTexts;
  paths: Record<string, string>;
  display: string[];
};

/** 读取某 agent 用于 provider 枚举的文件文本与路径。 */
async function readInventorySources(tool: string): Promise<InventorySources> {
  const home = await bridge.homeDir();
  const read = (p: string) => bridge.readFileOrEmpty(p);
  switch (tool) {
    case "claude": {
      const path = await bridge.joinPath(home, ".claude", "settings.json");
      return { texts: { settings: await read(path) }, paths: { settings: path }, display: [path] };
    }
    case "codex": {
      const path = await bridge.joinPath(await bridge.codexHome(), "config.toml");
      return { texts: { config: await read(path) }, paths: { config: path }, display: [path] };
    }
    case "reasonix": {
      const dir = await bridge.reasonixHome();
      const config = await bridge.joinPath(dir, "config.toml");
      const env = await bridge.joinPath(dir, ".env");
      return {
        texts: { config: await read(config), env: await read(env) },
        paths: { config, env },
        display: [config, env],
      };
    }
    case "dsh": {
      const dir = await bridge.dshHome();
      const config = await readDshConfig();
      const credentials = await bridge.joinPath(dir, ".credentials.yaml");
      return {
        texts: { settings: config.text, credentials: await read(credentials) },
        paths: { settings: config.path, credentials },
        display: [config.path, credentials],
      };
    }
    case "pi": {
      const dir = await bridge.joinPath(home, ".pi", "agent");
      const models = await bridge.joinPath(dir, "models.json");
      const settings = await bridge.joinPath(dir, "settings.json");
      return {
        texts: { models: await read(models), settings: await read(settings) },
        paths: { models, settings },
        display: [models, settings],
      };
    }
    case "omp": {
      const models = await bridge.joinPath(home, ".omp", "agent", "models.yml");
      return { texts: { models: await read(models) }, paths: { models }, display: [models] };
    }
    case "opencode": {
      const homeDir = await bridge.opencodeHome();
      const dataHome = await bridge.opencodeDataHome();
      const config = await bridge.joinPath(homeDir, "opencode.json");
      const auth = await bridge.joinPath(dataHome, "auth.json");
      return {
        texts: { config: await read(config), auth: await read(auth) },
        paths: { config, auth },
        display: [config, auth],
      };
    }
    case "grok": {
      const path = await bridge.joinPath(await bridge.grokHome(), "config.toml");
      return { texts: { config: await read(path) }, paths: { config: path }, display: [path] };
    }
    case "workbuddy":
    case "codebuddy": {
      const path = await buddyModelsPath(tool as BuddyKind);
      return { texts: { models: await read(path) }, paths: { models: path }, display: [path] };
    }
    case "hermes": {
      const path = await bridge.joinPath(await bridge.hermesHome(), "config.yaml");
      return { texts: { config: await read(path) }, paths: { config: path }, display: [path] };
    }
    default:
      return { texts: {}, paths: {}, display: [] };
  }
}

/** 一次枚举所有 agent 的 provider 清单(方案 B 的数据源)。 */
export async function agentInventories(cfg: bridge.AppConfig): Promise<AgentInventory[]> {
  const out: AgentInventory[] = [];
  for (const tool of INVENTORY_TOOLS) {
    const expected = await expectedBaseUrlFor(tool, cfg);
    const { texts, display } = await readInventorySources(tool);
    const inv = inventoryFor(tool, texts, {
      providerName: cfg.provider,
      appName: tool === "workbuddy" || tool === "codebuddy" ? cfg.displayName || cfg.provider : cfg.provider,
      wantBaseUrl: expected,
      wantApiKey: cfg.apiKey,
    });
    inv.configPaths = display;
    out.push(inv);
  }
  return out;
}

export type AgentModelSource = { ids: AgentModel[]; source: string; editable: boolean; reason?: string };

/** 读取某个 Agent 配置里已写入的模型(左侧列表按 Agent 聚焦用)。
 *  editable=false 时不支持在左侧增删改(Claude 角色映射 / cordis 形态的 dsh)。 */
export async function agentModels(tool: string, cfg: bridge.AppConfig): Promise<AgentModelSource> {
  const home = await bridge.homeDir();
  const readAt = async (path: string): Promise<{ text: string; source: string }> => ({ text: await bridge.readFileOrEmpty(path), source: path });
  switch (tool) {
    case "claude": {
      const x = await readAt(await bridge.joinPath(home, ".claude", "settings.json"));
      return { ids: modelsFromClaudeSettings(x.text), source: x.source, editable: false, reason: "Claude 的模型由角色映射管理,请在「配置」弹窗里调整" };
    }
    case "codex": {
      const x = await readAt(await bridge.joinPath(await bridge.codexHome(), "models.json"));
      return { ids: modelsFromCodexCatalog(x.text), source: x.source, editable: true };
    }
    case "pi": {
      const x = await readAt(await bridge.joinPath(home, ".pi", "agent", "models.json"));
      const ids = modelsFromPiModels(x.text, cfg.provider);
      // 插管型接入(pi-agent-dispenser):models.json 里没有本 provider,模型由插件维护,
      // 在左侧保存只会被 planRefreshPi 以「先跑配置」拒绝——直接标为只读并说明原因。
      if (ids.length === 0) {
        const plugin = await readPiPluginProvider();
        if (plugin && (plugin.name === cfg.provider || normUrl(plugin.baseUrl) === normUrl(cfg.baseUrl))) {
          return { ids: [], source: x.source, editable: false, reason: "Pi 由 pi-agent-dispenser 插件管理,模型请在插件里维护" };
        }
      }
      return { ids, source: x.source, editable: true };
    }
    case "opencode": {
      const x = await readAt(await bridge.joinPath(await bridge.opencodeHome(), "opencode.json"));
      return { ids: modelsFromOpenCodeConfig(x.text, cfg.provider), source: x.source, editable: true };
    }
    case "workbuddy":
    case "codebuddy": {
      const x = await readAt(await buddyModelsPath(tool as BuddyKind));
      return { ids: modelsFromBuddyModels(x.text, buddyVendor(cfg)), source: x.source, editable: true };
    }
    case "reasonix": {
      const x = await readAt(await bridge.joinPath(await bridge.reasonixHome(), "config.toml"));
      return { ids: modelsFromReasonixConfig(x.text, cfg.provider), source: x.source, editable: true };
    }
    case "grok": {
      const x = await readAt(await bridge.joinPath(await bridge.grokHome(), "config.toml"));
      return { ids: modelsFromGrokConfig(x.text, cfg.provider), source: x.source, editable: true };
    }
    case "dsh": {
      const f = await readDshConfig();
      return {
        ids: modelsFromDshConfig(f.text, cfg.provider),
        source: f.path,
        editable: !f.cordis,
        ...(f.cordis ? { reason: "当前 dsh 使用 cordis.patch.yml,模型请在该文件/插件里维护" } : {}),
      };
    }
    case "omp": {
      const x = await readAt(await bridge.joinPath(home, ".omp", "agent", "models.yml"));
      return { ids: modelsFromYamlProvider(x.text, ["providers", cfg.provider]), source: x.source, editable: true };
    }
    case "hermes": {
      const x = await readAt(await bridge.joinPath(await bridge.hermesHome(), "config.yaml"));
      return { ids: modelsFromYamlProvider(x.text, ["providers", cfg.provider]), source: x.source, editable: true };
    }
    default:
      return { ids: [], source: "", editable: false };
  }
}

export type AgentConfigFormat = "json" | "jsonc" | "toml" | "yaml" | "dotenv";
export type AgentConfigFile = { label: string; path: string; format: AgentConfigFormat; text: string };

/** 某个 Agent 可编辑的配置文件清单(详情弹窗用);不存在时 text 为空串。 */
export async function agentConfigFiles(tool: string): Promise<AgentConfigFile[]> {
  const home = await bridge.homeDir();
  const join = (...p: string[]) => bridge.joinPath(...p);
  const specs: { label: string; path: string; format: AgentConfigFormat }[] = [];
  switch (tool) {
    case "claude":
      specs.push({ label: "settings.json", path: await join(home, ".claude", "settings.json"), format: "jsonc" });
      break;
    case "codex": {
      const dir = await bridge.codexHome();
      specs.push({ label: "config.toml", path: await join(dir, "config.toml"), format: "toml" });
      specs.push({ label: "models.json", path: await join(dir, "models.json"), format: "json" });
      break;
    }
    case "dsh": {
      const dir = await bridge.dshHome();
      const cfgFile = await readDshConfig();
      specs.push({ label: cfgFile.cordis ? "cordis.patch.yml" : "settings.yaml", path: cfgFile.path, format: "yaml" });
      specs.push({ label: ".credentials.yaml", path: await join(dir, ".credentials.yaml"), format: "yaml" });
      break;
    }
    case "pi": {
      const dir = await join(home, ".pi", "agent");
      specs.push({ label: "models.json", path: await join(dir, "models.json"), format: "json" });
      specs.push({ label: "settings.json", path: await join(dir, "settings.json"), format: "json" });
      break;
    }
    case "omp": {
      const dir = await join(home, ".omp", "agent");
      specs.push({ label: "models.yml", path: await join(dir, "models.yml"), format: "yaml" });
      specs.push({ label: "config.yml", path: await join(dir, "config.yml"), format: "yaml" });
      break;
    }
    case "reasonix": {
      const dir = await bridge.reasonixHome();
      specs.push({ label: "config.toml", path: await join(dir, "config.toml"), format: "toml" });
      specs.push({ label: ".env", path: await join(dir, ".env"), format: "dotenv" });
      break;
    }
    case "opencode": {
      specs.push({ label: "opencode.json", path: await join(await bridge.opencodeHome(), "opencode.json"), format: "jsonc" });
      specs.push({ label: "auth.json", path: await join(await bridge.opencodeDataHome(), "auth.json"), format: "json" });
      break;
    }
    case "grok":
      specs.push({ label: "config.toml", path: await join(await bridge.grokHome(), "config.toml"), format: "toml" });
      break;
    case "workbuddy":
    case "codebuddy":
      specs.push({ label: "models.json", path: await buddyModelsPath(tool as BuddyKind), format: "json" });
      break;
    case "hermes":
      specs.push({ label: "config.yaml", path: await join(await bridge.hermesHome(), "config.yaml"), format: "yaml" });
      break;
  }
  const out: AgentConfigFile[] = [];
  for (const s of specs) out.push({ ...s, text: await bridge.readFileOrEmpty(s.path) });
  return out;
}

/** dsh 配置文件:旧版 settings.yaml,或 cordis 版 ~/.dsh/cordis.patch.yml(列表补丁形态)。 */
async function readDshConfig(): Promise<{ path: string; text: string; cordis: boolean }> {
  const dir = await bridge.dshHome();
  const legacy = await bridge.joinPath(dir, "settings.yaml");
  const legacyText = await bridge.readFileOrEmpty(legacy);
  if (legacyText.trim()) return { path: legacy, text: legacyText, cordis: false };
  const cordis = await bridge.joinPath(dir, "cordis.patch.yml");
  const cordisText = await bridge.readFileOrEmpty(cordis);
  if (cordisText.trim()) return { path: cordis, text: cordisText, cordis: true };
  return { path: legacy, text: legacyText, cordis: false };
}

/** 删除点名的同凭据 provider(先重读文件并重新校验,防检测后文件被外部改动)。 */
export async function cleanupAgentProviders(tool: string, names: string[], cfg: bridge.AppConfig): Promise<FlowResult> {
  if (names.length === 0) return { changes: [], lines: [`${INVENTORY_LABELS[tool as keyof typeof INVENTORY_LABELS] ?? tool}: 未选择要清理的 provider`] };
  const expected = await expectedBaseUrlFor(tool, cfg);
  const sources = await readInventorySources(tool);
  const inv = inventoryFor(tool, sources.texts, {
    providerName: cfg.provider,
    appName: tool === "workbuddy" || tool === "codebuddy" ? cfg.displayName || cfg.provider : cfg.provider,
    wantBaseUrl: expected,
    wantApiKey: cfg.apiKey,
  });
  for (const name of names) {
    const e = inv.entries.find((x) => x.name === name);
    if (!e) throw new Error(`${inv.label}: 未找到 provider ${name}`);
    if (!e.removable) throw new Error(`${inv.label} / ${name}: ${e.reason ?? "不可删除"}`);
  }
  const r = removeProviders(tool, sources.texts, names);
  if (r.removed.length !== names.length) {
    throw new Error(`${inv.label}: 实际删除 ${r.removed.length} 个,与选择 ${names.length} 个不一致,已中止`);
  }
  const lines: string[] = [`${inv.label}: 删除 provider ${r.removed.join(", ")}`];
  const changes: string[] = [`删除 provider: ${r.removed.join(", ")}`];
  for (const [key, text] of Object.entries(r.texts)) {
    const path = sources.paths[key];
    if (!path) continue;
    const before = sources.texts[key] ?? "";
    if (text === before) continue;
    const w = await bridge.writeWithBackup(path, text);
    lines.push(`  ${path}${backupSuffix(w)}`);
  }
  return { changes, lines };
}

/** 把某个已存在的同凭据 provider 设为该 agent 的当前 provider(只改选择器)。 */
export async function setActiveAgentProvider(tool: string, name: string, cfg: bridge.AppConfig): Promise<FlowResult> {
  const expected = await expectedBaseUrlFor(tool, cfg);
  const sources = await readInventorySources(tool);
  const inv = inventoryFor(tool, sources.texts, {
    providerName: cfg.provider,
    appName: tool === "workbuddy" || tool === "codebuddy" ? cfg.displayName || cfg.provider : cfg.provider,
    wantBaseUrl: expected,
    wantApiKey: cfg.apiKey,
  });
  const e = inv.entries.find((x) => x.name === name);
  if (!e) throw new Error(`${inv.label}: 未找到 provider ${name}`);
  if (!e.matchesCurrent) throw new Error(`${inv.label} / ${name}: baseUrl/Key 与当前网关不一致，不能设为当前`);
  if (e.active) return { changes: [], lines: [`${inv.label}: ${name} 已经是当前 provider`] };
  const r = setActiveProviderInTexts(tool, sources.texts, name);
  if (!r.changed) return { changes: [], lines: [`${inv.label}: 当前 provider 已是 ${name}`] };
  const lines: string[] = [`${inv.label}: 当前 provider → ${name}`];
  const changes: string[] = [`当前 provider → ${name}`];
  for (const [key, text] of Object.entries(r.texts)) {
    const path = sources.paths[key];
    if (!path) continue;
    const w = await bridge.writeWithBackup(path, text);
    lines.push(`  ${path}${backupSuffix(w)}`);
  }
  return { changes, lines };
}

export function toDshEntries(models: ResolvedModel[]): DshModelEntry[] {
  return models.map((m) => {
    const entry: DshModelEntry = { id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: m.reasoning };
    if (m.name && m.name !== m.id) entry.name = m.name;
    if (m.thinkingLevelMap) {
      let efforts: Record<string, string | null> = {};
      if (m.reasoning && isDeepseekModel(m.id)) {
        // dsh(pi-ai) 的 DeepSeek 权威 reasoningEfforts:最高档用 max(非 xhigh),
        // flash 额外支持 low。与 pi 的 xhigh 体系不同,需单独映射,否则
        // dsh 默认请求 max 档时映射为 null,网关返回 400 INVALID_REQUEST。
        efforts = dshDeepseekEfforts(m.id);
      } else {
        // off 也照抄:模型表/兼容层把 off 映射成具体拼写(如 gpt-6-luna 的 none)时,
        // dsh 的 Off 档必须显式发那个拼写(省略会被网关按非 none 处理 → 带工具 400)。
        for (const [level, wire] of Object.entries(m.thinkingLevelMap)) {
          if (typeof wire === "string" && wire.length > 0) efforts[level] = wire;
        }
      }
      if (Object.keys(efforts).length > 0) entry.reasoningEfforts = efforts;
    }
    if (m.input?.includes("image")) entry.input = m.input;
    return entry;
  });
}

/** dsh(pi-ai) 内置目录的 DeepSeek 权威 reasoningEfforts(参考 @earendil-works/pi-ai deepseek 目录)。 */
export function dshDeepseekEfforts(id: string): Record<string, string> {
  // flash 族(含 vision-exp 等变体)额外支持 low 档
  if (/^deepseek-v4-flash/.test(id)) return { low: "low", high: "high", max: "max" };
  return { high: "high", max: "max" };
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

/**
 * Codex 可见模型规划(供 UI 判断是否需要弹「选模型」):
 * - 传入 memory(上次的可见集合 + 当时的完整模型列表)时以其为准:网关之后新增的模型
 *   仍按「超上限即弹框」处理;
 * - 无 memory(还没做过选择)时沿用既有 models.json 的可见集合(旧行为)。
 */
export async function codexListedPlan(
  cfg: bridge.AppConfig,
  modelIds: string[],
  memory?: { listed?: string[]; known?: string[] },
): Promise<CodexListedPlan> {
  const home = await bridge.codexHome();
  const modelsPath = await bridge.joinPath(home, "models.json");
  const resolved = buildResolvedModels(modelIds);
  return codexListedPlanFrom(resolved, await bridge.readFileOrEmpty(modelsPath), cfg.defaultModel, memory);
}

/** 可见集合计划:优先用配置里的记忆(cfg.codexListed/codexKnown),缺省用现有 models.json(旧行为)。 */
function codexListedPlanFrom(
  resolved: ResolvedModel[],
  existingJson: string,
  configuredDefault: string | undefined,
  memory?: { listed?: string[]; known?: string[] },
): CodexListedPlan {
  const idSet = new Set(resolved.map((m) => m.id));
  const listed = (memory?.listed ?? []).filter((id) => idSet.has(id));
  const source = listed.length > 0 ? syntheticCatalogJson(listed, memory?.known ?? [], idSet) : existingJson;
  return planCodexListed(resolved, source, {
    // 与写入 config.toml 的默认模型同规则(同一排序后的列表),避免预选与实际默认不一致
    defaultModel: pickDefaultModel(resolved.map((m) => m.id), configuredDefault),
  });
}

/** 由 profile 记忆合成等价的 models.json(可见=上次所选;已知但未选=hide;未知=算新增)。 */
function syntheticCatalogJson(listed: string[], known: string[], idSet: Set<string>): string {
  const listedSet = new Set(listed);
  return JSON.stringify({
    models: [
      ...listed.map((slug) => ({ slug, visibility: "list" })),
      ...known.filter((id) => idSet.has(id) && !listedSet.has(id)).map((slug) => ({ slug, visibility: "hide" })),
    ],
  });
}

export async function configureCodex(cfg: bridge.AppConfig, modelIds: string[], listed?: string[]): Promise<FlowResult> {
  const home = await bridge.codexHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const modelsPath = await bridge.joinPath(home, "models.json");
  const resolved = buildResolvedModels(modelIds);
  const defaultModel = pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel);

  // Codex 转换代理:开启时把 Codex 的 base_url 指向本机代理(独立常驻进程),
  // 代理按模型规则把 Responses 翻译成 Chat 打到网关(网关对 gpt-5.6 家族
  // /responses 转换不可用);其它模型代理原样透传。
  const official = cfg.codexAccount === "official";
  let baseUrl = cfg.baseUrl;
  const proxyLines: string[] = [];
  if (official) {
    proxyLines.push("官方账号模式:Codex 走 ChatGPT 登录与自带目录(不写自建 provider 指向)");
  } else if (resolvedCodexBaseUrlSource(cfg) === "chatgpt") {
    baseUrl = cfg.chatgptBaseUrl.trim();
    proxyLines.push(`Codex 端点:ChatGPT 兼容端点 ${baseUrl}(直连,不走本机转换代理)`);
    await bridge.proxyStop().catch(() => {});
  } else if (cfg.codexProxy?.enabled ?? true) {
    const st = await bridge.proxyStart(cfg.codexProxy?.port ?? CODX_PROXY_DEFAULT_PORT, cfg.baseUrl, CODX_PROXY_CONVERT_PATTERN, modelsPath);
    baseUrl = codexProxyBaseUrl(st.port, st.codexHost);
    proxyLines.push(`转换代理: ${baseUrl} → ${cfg.baseUrl}`);
    if (st.hijackWarning) proxyLines.push(`⚠️ ${st.hijackWarning}`);
    if (codexProxyNeeded(modelIds)) {
      proxyLines.push(
        CODX_PROXY_CONVERT_PATTERN === "*"
          ? "  全部模型经代理转 Chat Completions(网关 /responses 不执行工具调用)"
          : `  ${CODX_PROXY_CONVERT_PATTERN} 家族经代理转 Chat Completions(网关 /responses 不可用)`,
      );
    } else {
      proxyLines.push("  当前模型列表为空,代理无请求可转");
    }
  }

  // 模型目录先规划:保留现有 models.json 里非本 app 写入的条目(兼容用户已有模型);
  // 可见集合沿用现有 models.json(用户上次的选择),上限 CODX_MAX_LISTED_MODELS,超出由 UI 先让用户挑选。
  // 先规划的原因:残留 provider 段清理要用到目录里发现的残留 provider 名。
  // 官方账号模式不碰 models.json:自建网关的模型目录保留,切回自建时无需重新选择。
  const existingModels = await bridge.readFileOrEmpty(modelsPath);
  let listedSet: string[] = [];
  let catPlan: ReturnType<typeof codexCatalogPlan> | null = null;
  let modelsJson: string | null = null;
  if (!official) {
    listedSet = listed ?? planCodexListed(resolved, existingModels, { defaultModel }).listed;
    catPlan = codexCatalogPlan(resolved, cfg.provider, existingModels, listedSet, ownProviderNames(cfg));
    modelsJson = JSON.stringify({ models: [...catPlan.kept, ...catPlan.entries] }, null, 2) + "\n";
  }

  const cfgText = await bridge.readFileOrEmpty(configPath);
  const patched = patchCodexConfigToml(cfgText, {
    providerName: cfg.provider,
    account: cfg.codexAccount,
    baseUrl,
    apiKey: cfg.apiKey,
    defaultModel,
    modelsJsonPath: modelsPath,
    // 顶层 model 不在本次模型列表里(切换网关后旧模型失效)时改写为默认模型
    modelIds: resolved.map((m) => m.id),
  });
  // 残留 provider 段清理:与 models.json 的残留条目同一次判定(只清本 app 写过、且已不在配置里的名字)
  const orphanNames = official ? [] : [...new Set([...cfg.knownProviders.filter((n) => n !== cfg.provider), ...(catPlan?.orphanProviders ?? [])])];
  const sections = orphanNames.length > 0 ? removeModelProviderSections(patched.text, orphanNames) : { text: patched.text, removed: [] };
  const nextText = sections.text;
  for (const n of sections.removed) patched.changes.push(`清理残留 provider 段 [model_providers.${n}]`);

  // 内容无变化则不写盘、不产生备份
  const written = nextText !== cfgText ? await bridge.writeWithBackup(configPath, nextText) : null;
  const modelsWritten = modelsJson !== null && modelsJson !== existingModels ? await bridge.writeWithBackup(modelsPath, modelsJson) : null;

  const lines = [
    `config.toml: ${written ? written.path : "无变化,未写入"}`,
    `  ${patched.changes.join(", ") || "无变化"}`,
    official
      ? "models.json: 保留原样(未修改)"
      : `models.json: ${modelsWritten ? `${modelsWritten.path}(${resolved.length} 个模型,可见 ${listedSet.length} / 隐藏 ${resolved.length - listedSet.length},上限 ${CODX_MAX_LISTED_MODELS})` : "无变化,未写入"}`,
    ...(catPlan && catPlan.orphans.length > 0
      ? [`清理旧 provider 残留 ${catPlan.orphans.length} 条(${catPlan.orphanProviders.join(", ")}: ${catPlan.orphans.slice(0, 5).join(", ")}${catPlan.orphans.length > 5 ? " …" : ""})`]
      : []),
    ...(sections.removed.length > 0 ? [`清理残留 provider 段:${sections.removed.map((n) => `[model_providers.${n}]`).join(", ")}`] : []),
    ...proxyLines,
  ];
  const bl = backupLine(written);
  if (bl) lines.push(bl);
  return { changes: patched.changes, lines };
}

/** 代理开关切换后同步 Codex 已写入的端点:只改本 app provider 段的 base_url。
 *  未配置过(段不存在)或官方账号模式时不写盘,等「配置」按当前开关写入。 */
export async function syncCodexProxyEndpoint(cfg: bridge.AppConfig): Promise<{ changed: boolean; lines: string[] }> {
  if (cfg.codexAccount === "official") {
    return { changed: false, lines: ["官方账号模式:不使用自建 provider,跳过端点同步"] };
  }
  const configPath = await bridge.joinPath(await bridge.codexHome(), "config.toml");
  const text = await bridge.readFileOrEmpty(configPath);
  const want = await expectedBaseUrlFor("codex", cfg);
  const r = patchCodexProviderBaseUrl(text, cfg.provider, want);
  if (!r.found) {
    return { changed: false, lines: [`Codex 尚未写入 [model_providers.${cfg.provider}],端点等「配置」时按开关写入`] };
  }
  if (!r.changed) return { changed: false, lines: [`Codex 端点已是 ${want}`] };
  const w = await bridge.writeWithBackup(configPath, r.text);
  const lines = [`Codex 端点已同步: base_url = ${want}`];
  const bl = backupLine(w);
  if (bl) lines.push(bl);
  return { changed: true, lines };
}

/** 本 app 用过的 provider 名(当前值 + 历史值:改过名后旧条目仍属本 app,并可在下架时一并清理)。 */
function ownProviderNames(cfg: bridge.AppConfig): string[] {
  return [...new Set([cfg.provider, ...(cfg.knownProviders ?? [])])].filter((n) => n.length > 0);
}

/** Codex 官方登录凭据是否存在(切换官方账号时用于判断是否还要登录)。 */
export async function codexAuthExists(): Promise<boolean> {
  return await bridge.exists(await bridge.joinPath(await bridge.codexHome(), "auth.json"));
}

export async function codexStatus(cfg?: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.codexHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const modelsPath = await bridge.joinPath(home, "models.json");
  const authPath = await bridge.joinPath(home, "auth.json");
  const s = parseCodexStatus(await bridge.readFileOrEmpty(configPath), await bridge.readFileOrEmpty(modelsPath), {
    configExists: await bridge.exists(configPath),
    authJsonExists: await bridge.exists(authPath),
  });
  const cli = await detectAgentCli("codex");
  const directChatgpt = !!cfg && cfg.codexAccount !== "official" && resolvedCodexBaseUrlSource(cfg) === "chatgpt";
  let proxyLine = `转换代理: 未启用`;
  if (directChatgpt) {
    proxyLine = `Codex 端点: ChatGPT 兼容端点 ${cfg!.chatgptBaseUrl.trim()}(直连,绕过本机转换代理)`;
  } else {
    try {
      const p = await bridge.proxyStatus();
      if (p.running) {
        proxyLine = `转换代理: 运行中 (http://${p.codexHost ?? "localhost"}:${p.port},规则 ${p.pattern ?? "-"},→ ${p.upstream ?? "?"})`;
        if (p.hijackWarning) proxyLine += `\n⚠️ ${p.hijackWarning}`;
      } else {
        proxyLine = `转换代理: 未运行(代理模式开启但进程不在,Codex 请求会失败,请重跑「配置」)`;
      }
    } catch {
      proxyLine = `转换代理: 状态查询失败`;
    }
  }
  return [
    `Codex home: ${home}`,
    `config.toml: ${s.configExists ? "存在" : "缺失"}`,
    `auth.json: ${s.authJsonExists ? "存在" : "缺失"}${s.requiresOpenaiAuth ? "(requires_openai_auth=true,风险!)" : ""}`,
    `model_provider: ${s.provider ?? "(未设置)"}`,
    `model: ${s.model ?? "(未设置)"}`,
    `model_catalog_json: ${s.modelCatalogJson ?? "(未设置!)"}`,
    `provider 段: ${s.providerConfigured ? "已配置" : "未配置"}`,
    `models.json: ${s.catalogCount} 条(list ${s.catalogList} / hide ${s.catalogHide},可见上限 ${CODX_MAX_LISTED_MODELS};超出会让客户端模型列表渲染错乱)`,
    proxyLine,
    `codex CLI: ${cli ?? "未检测到"}`,
  ];
}

// ---------------------------------------------------------------------------
// Reasonix
// ---------------------------------------------------------------------------

export async function configureReasonix(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.reasonixHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const envPath = await bridge.joinPath(home, ".env");
  const apiKeyEnv = deriveKeyRef(cfg.provider);
  const resolved = buildResolvedModels(modelIds);
  const modelContexts: Record<string, number> = {};
  for (const m of resolved) modelContexts[m.id] = m.contextWindow;

  const cfgText = await bridge.readFileOrEmpty(configPath);
  const patched = patchReasonixProvider(cfgText, {
    providerName: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKeyEnv,
    modelIds: resolved.map((m) => m.id),
    defaultModel: pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel),
    modelContexts,
  });

  // 内容无变化则不写盘、不产生备份
  const written = patched.text !== cfgText ? await bridge.writeWithBackup(configPath, patched.text) : null;
  const envText = await bridge.readFileOrEmpty(envPath);
  const envPatched = bridge.upsertEnvKey(envText, apiKeyEnv, cfg.apiKey);
  const envWritten = envPatched.changed ? await bridge.writeSecret(envPath, envPatched.text) : envPath;

  const lines = [
    `config.toml: ${written ? written.path : "无变化,未写入"}`,
    `  ${patched.changes.join(", ") || "无变化"}`,
    `凭据: ${envWritten}(${apiKeyEnv}${envPatched.changed ? "" : ",已存在"})`,
  ];
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: patched.changes, lines };
}

export async function generateReasonixAuth(): Promise<FlowResult> {
  const home = await bridge.reasonixHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const token = generateToken();
  const cfgText = await bridge.readFileOrEmpty(configPath);
  const patched = patchReasonixServeAuth(cfgText, "token", token);
  const written = await bridge.writeWithBackup(configPath, patched.text);
  const lines = [
    `Token: ${token}`,
    `写入: ${written.path} 的 [serve] 段(auth_mode = "token")`,
    `本机访问: http://127.0.0.1:8787/#token=${token}`,
    `局域网/公网: reasonix serve --addr 0.0.0.0:8787 --token ${token}`,
    `重新生成会覆盖旧 token,旧 token 立即失效`,
  ];
  return { changes: patched.changes, lines };
}

export async function disableReasonixAuth(): Promise<FlowResult> {
  const home = await bridge.reasonixHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const cfgText = await bridge.readFileOrEmpty(configPath);
  const patched = patchReasonixServeAuth(cfgText, "none");
  if (patched.changes.length === 0) return { changes: [], lines: ["鉴权已处于关闭状态,无需修改"] };
  const written = await bridge.writeWithBackup(configPath, patched.text);
  return { changes: patched.changes, lines: [`已关闭鉴权(${patched.changes.join(", ")})`, `写入: ${written.path}`] };
}

export async function reasonixStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.reasonixHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const envPath = await bridge.joinPath(home, ".env");
  const s = parseReasonixStatus(await bridge.readFileOrEmpty(configPath), await bridge.readFileOrEmpty(envPath), cfg.provider);
  const cli = await detectAgentCli("reasonix");
  return [
    `Reasonix home: ${home}`,
    `config.toml: ${s.configExists ? "存在" : "缺失"}`,
    `[serve] auth_mode: ${s.authMode ?? "(未设置,默认 none)"}`,
    `[serve] token: ${s.tokenSet && s.tokenMasked ? `${s.tokenMasked}(已设置)` : "未设置"}`,
    `provider ${cfg.provider}: ${s.providerConfigured ? `已配置(${s.providerModels} 个模型, default=${s.providerDefault ?? "无"})` : "未配置"}`,
    `  api_key_env: ${s.providerApiKeyEnv ?? "(无)"}`,
    `  API Key 在 .env: ${s.keyInEnvFile ? "是" : "否"}`,
    `reasonix CLI: ${cli ?? "未检测到"}`,
  ];
}

// ---------------------------------------------------------------------------
// DeepSeek Harness (dsh)
// ---------------------------------------------------------------------------

export async function configureDsh(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.dshHome();
  const settingsPath = await bridge.joinPath(home, "settings.yaml");
  const credPath = await bridge.joinPath(home, ".credentials.yaml");
  const apiKeyEnv = deriveKeyRef(cfg.provider);
  const resolved = buildResolvedModels(modelIds);
  const defaultModel = pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel);

  const originalSettings = await bridge.readFileOrEmpty(settingsPath);
  let settingsText = originalSettings;
  const cleanup: string[] = [];
  // 只清理改 provider 名后残留的旧 provider 路由;llm-deepseek 段由 dsh 自己维护,不动
  const rmProv = removeDshOtherProviders(settingsText, cfg.provider);
  if (rmProv.removed.length > 0) {
    settingsText = rmProv.text;
    cleanup.push(`清理旧 provider 路由: ${rmProv.removed.join(", ")}`);
  }

  // 所有模型(含 DeepSeek)统一走 llm-pi-ai 的 hand-declared route(对齐 dsh 官方
  // acme-gateway 示例):DeepSeek 模型靠 reasoningEfforts + compat.thinkingFormat
  // 声明推理能力与 DeepSeek 方言,私有网关 URL 认不出方言所以必须显式声明。
  const entries = toDshEntries(resolved);
  const p1 = patchDshProvider(settingsText, {
    providerName: cfg.provider,
    displayName: cfg.displayName || cfg.provider,
    apiKeyEnv,
    baseUrl: cfg.baseUrl,
    models: entries,
  });
  const p2 = patchDshDefaultModel(p1.text, cfg.provider, defaultModel);
  const allChanges = [...cleanup, ...p1.changes, ...p2.changes];

  // 内容无变化则不写盘、不产生备份
  const written = p2.text !== originalSettings ? await bridge.writeWithBackup(settingsPath, p2.text) : null;
  const credText = await bridge.readFileOrEmpty(credPath);
  const credPatched = upsertDshCredentialYaml(credText, apiKeyEnv, cfg.apiKey);
  const credWritten = credPatched.changed ? await bridge.writeSecret(credPath, credPatched.text) : credPath;

  const lines = [
    `settings.yaml: ${written ? written.path : "无变化,未写入"}`,
    `  ${allChanges.join(", ") || "无变化"}`,
    `凭据: ${credWritten}(${apiKeyEnv}${credPatched.changed ? "" : ",已存在"})`,
    `Web UI: http://127.0.0.1:3080`,
    `启动: npx @deepseek-ai/dsh web`,
  ];
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: allChanges, lines };
}

export async function dshStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.dshHome();
  const cfgFile = await readDshConfig();
  const settingsPath = cfgFile.path;
  const credPath = await bridge.joinPath(home, ".credentials.yaml");
  const apiKeyEnv = deriveKeyRef(cfg.provider);
  const s = parseDshStatus(cfgFile.text, await bridge.readFileOrEmpty(credPath), cfg.provider, apiKeyEnv);
  const cli = await detectAgentCli("dsh");
  return [
    `dsh home: ${home}`,
    `配置文件: ${settingsPath}${cfgFile.cordis ? "(cordis 形态,由 - id: llm-pi-ai 补丁管理)" : ""}`,
    `.credentials.yaml: ${s.credentialsExists ? "存在" : "缺失"}`,
    `provider ${cfg.provider}: ${s.providerConfigured ? `已配置(${s.providerModels} 个模型)` : "未配置"}`,
    `  api_key_env: ${s.providerApiKeyEnv ?? "(无)"}`,
    `  baseURL: ${s.providerBaseUrl ?? "(无)"}`,
    `  默认模型: ${s.defaultModelProvider ? `${s.defaultModelProvider}/${s.defaultModelModel ?? ""}` : "(未设置)"}`,
    `  凭据在 .credentials.yaml: ${s.credentialStored ? "是" : "否"}`,
    `dsh CLI: ${cli ?? "未检测到(可用 npx @deepseek-ai/dsh web 启动)"}`,
  ];
}

// ---------------------------------------------------------------------------
// Grok (grok CLI)
// ---------------------------------------------------------------------------

export async function configureGrok(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.grokHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const resolved = buildResolvedModels(modelIds);
  const models = resolved.map((m) => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens }));

  const cfgText = await bridge.readFileOrEmpty(configPath);
  const patched = patchGrokConfigToml(cfgText, {
    providerName: cfg.provider,
    label: cfg.displayName || cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    defaultModel: pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel),
    models,
  });
  // 内容无变化则不写盘、不产生备份
  const written = patched.text !== cfgText ? await bridge.writeWithBackup(configPath, patched.text) : null;

  const lines = [
    `config.toml: ${written ? written.path : "无变化,未写入"}`,
    `  ${patched.changes.join(", ") || "无变化"}`,
    `API Key 以明文写入 [model_providers.${cfg.provider}](同 Codex experimental_bearer_token 先例;grok 不加载 home .env,env_key 需 shell 导出故不用)`,
    `官方 grok 模型保留走官方通道(grok 内 /model 随时切换,无需 grok logout)`,
  ];
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: patched.changes, lines };
}

export async function grokStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.grokHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const authPath = await bridge.joinPath(home, "auth.json");
  const s = parseGrokStatus(await bridge.readFileOrEmpty(configPath), cfg.provider);
  const cli = await detectAgentCli("grok");
  return [
    `Grok home: ${home}`,
    `config.toml: ${s.configExists ? "存在" : "缺失(使用内置默认)"}`,
    `auth.json(官方会话): ${(await bridge.exists(authPath)) ? "存在(不影响自定义模型,鉴权优先级低于 per-model api_key)" : "不存在"}`,
    `provider ${cfg.provider}: ${s.providerConfigured ? `已配置(${s.providerModels} 个模型)` : "未配置"}`,
    `  base_url: ${s.providerBaseUrl ?? "(无)"}`,
    `  api_key: ${s.providerApiKeySet ? `${s.providerApiKeyMasked}(明文存放于 config.toml)` : "(未写入)"}`,
    `[models] default: ${s.defaultModel ?? "(未设置)"}`,
    `模型块按 [model.<id>] 写入(含点号 ID 用引号键,如 [model."glm-5.3"])`,
    `grok CLI: ${cli ?? `未在 PATH 中找到(官方安装: curl -fsSL https://x.ai/cli/install.sh | sh)`}`,
  ];
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

import { CLAUDE_PROXY_DEFAULT_PORT, claudeProxyBaseUrl, deriveAnthropicUrl, formatClaudeModel, patchClaudeSettings, parseClaudeStatus } from "./core/claude";
import { patchPiModelsJson, patchPiSettings, parsePiStatus } from "./core/pi";

export type ClaudeRoleSelection = {
  main: string;
  haiku: string;
  sonnet: string;
  opus: string;
  fable: string;
  subagent: string;
};

/** 读取当前 ~/.claude/settings.json 的角色模型(去掉 [1m]/[200k] 后缀),用于弹窗默认值。 */
export async function getClaudeCurrentRoles(): Promise<ClaudeRoleSelection | null> {
  const home = await bridge.homeDir();
  const settingsPath = await bridge.joinPath(home, ".claude", "settings.json");
  const s = parseClaudeStatus(await bridge.readFileOrEmpty(settingsPath));
  if (!s.model && !s.haikuModel && !s.sonnetModel && !s.opusModel && !s.fableModel && !s.subagentModel) {
    return null;
  }
  const strip = (v: string | null): string => (v ? v.replace(/\[[^\]]*\]$/, "") : "");
  return {
    main: strip(s.model),
    haiku: strip(s.haikuModel),
    sonnet: strip(s.sonnetModel),
    opus: strip(s.opusModel),
    fable: strip(s.fableModel),
    subagent: strip(s.subagentModel),
  };
}

export async function configureClaude(cfg: bridge.AppConfig, roles: ClaudeRoleSelection): Promise<FlowResult> {
  const home = await bridge.homeDir();
  const settingsPath = await bridge.joinPath(home, ".claude", "settings.json");
  // 每个角色的模型按真实上下文窗口加官方后缀([1m]/[200k])
  const fmt = (id: string): string => {
    const cw = buildResolvedModels(id ? [id] : [])[0]?.contextWindow ?? 0;
    return formatClaudeModel(id, cw);
  };
  const mainCw = buildResolvedModels([roles.main])[0]?.contextWindow ?? 0;
  const anthropicBaseUrl = cfg.claudeProxy?.enabled
    ? await claudeProxyUrlFor(cfg)
    : cfg.anthropicBaseUrl || deriveAnthropicUrl(cfg.baseUrl);
  const originalJson = await bridge.readFileOrEmpty(settingsPath);
  const patched = patchClaudeSettings(originalJson, {
    anthropicBaseUrl,
    apiKey: cfg.apiKey,
    mainModel: fmt(roles.main),
    roles: {
      haiku: fmt(roles.haiku),
      sonnet: fmt(roles.sonnet),
      opus: fmt(roles.opus),
      fable: fmt(roles.fable),
      subagent: fmt(roles.subagent),
    },
    // 主模型 <200k 无后缀时用全局兜底;否则后缀已足够,不设以免冲突
    maxContextTokens: mainCw > 0 && mainCw < 200_000 ? mainCw : undefined,
  });
  const written = patched.text !== originalJson ? await bridge.writeWithBackup(settingsPath, patched.text) : null;
  const lines = [
    `settings.json: ${written ? written.path : "无变化,未写入"}`,
    `  ${patched.changes.join(", ") || "无变化"}`,
    `Anthropic 端点: ${anthropicBaseUrl}`,
    ...(written && jsonStrictness(originalJson) === "jsonc"
      ? ["  原文件含尾逗号或注释,已按严格 JSON 重写(否则 Claude Code 会整份跳过)"]
      : []),
  ];
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: patched.changes, lines };
}

export async function claudeStatus(): Promise<string[]> {
  const home = await bridge.homeDir();
  const settingsPath = await bridge.joinPath(home, ".claude", "settings.json");
  const s = parseClaudeStatus(await bridge.readFileOrEmpty(settingsPath));
  const cli = await detectAgentCli("claude");
  return [
    `Claude 配置: ${settingsPath}`,
    `settings.json: ${s.settingsExists ? "存在" : "缺失"}`,
    `  JSON 格式: ${JSON_STRICTNESS_LABEL[jsonStrictness(await bridge.readFileOrEmpty(settingsPath))]}`,
    `ANTHROPIC_BASE_URL: ${s.baseUrl ?? "(未设置)"}`,
    `ANTHROPIC_AUTH_TOKEN: ${s.authTokenSet ? "已设置" : "未设置"}`,
    `ANTHROPIC_MODEL: ${s.model ?? "(未设置)"}`,
    `claude CLI: ${cli ?? "未检测到"}`,
  ];
}

// ---------------------------------------------------------------------------
// pi agent
// ---------------------------------------------------------------------------

export async function configurePi(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.homeDir();
  const piDir = await bridge.joinPath(home, ".pi", "agent");
  const modelsPath = await bridge.joinPath(piDir, "models.json");
  const settingsPath = await bridge.joinPath(piDir, "settings.json");
  const resolved = buildResolvedModels(modelIds);
  const defaultModel = pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel);

  const originalModels = await bridge.readFileOrEmpty(modelsPath);
  const originalSettings = await bridge.readFileOrEmpty(settingsPath);
  const p1 = patchPiModelsJson(originalModels, {
    providerName: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    models: resolved,
  });
  const p2 = patchPiSettings(originalSettings, cfg.provider, defaultModel);
  const allChanges = [...p1.changes, ...p2.changes];
  // 内容无变化则不写盘、不产生备份
  const w1 = p1.text !== originalModels ? await bridge.writeWithBackup(modelsPath, p1.text) : null;
  const w2 = p2.text !== originalSettings ? await bridge.writeWithBackup(settingsPath, p2.text) : null;

  const lines = [
    `models.json: ${w1 ? w1.path : "无变化,未写入"}`,
    `  ${p1.changes.join(", ") || "无变化"}`,
    `settings.json: ${w2 ? w2.path : "无变化,未写入"}`,
    `  ${p2.changes.join(", ") || "无变化"}`,
    `默认模型: ${cfg.provider}/${defaultModel}(Pi 内用 /model 切换,重启 Pi 生效)`,
  ];
  const overlaid = resolved.filter((m) => gatewayOverlayFor(m.id)).map((m) => m.id);
  if (overlaid.length > 0) {
    lines.push(`网关兼容层: ${overlaid.join(", ")} 思考档一律强制 reasoning_effort=none(该网关 chat 路由 tools×reasoning 互斥,且省略按非 none 默认处理 → 带工具必 400)`);
  }
  if (w1?.backup) lines.push(`备份: ${w1.backup}`);
  return { changes: allChanges, lines };
}

type PiPluginProvider = { name: string; baseUrl: string; apiKey: string; models: string[] };

/** pi-agent-dispenser 的自定义网关:存于 ~/.pi/agent/custom-providers.json(不在 Pi 的 models.json)。 */
async function readPiPluginProvider(): Promise<PiPluginProvider | null> {
  const home = await bridge.homeDir();
  const text = await bridge.readFileOrEmpty(await bridge.joinPath(home, ".pi", "agent", "custom-providers.json"));
  if (!text.trim()) return null;
  try {
    const doc = parseJsonc<{ provider?: Record<string, unknown> }>(text);
    const p = doc.provider;
    if (!p || typeof p.baseUrl !== "string" || !p.baseUrl) return null;
    return {
      name: typeof p.name === "string" ? p.name : "",
      baseUrl: p.baseUrl,
      apiKey: typeof p.apiKey === "string" ? p.apiKey : "",
      models: Array.isArray(p.models) ? p.models.filter((x): x is string => typeof x === "string") : [],
    };
  } catch {
    return null;
  }
}

export async function piStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.homeDir();
  const piDir = await bridge.joinPath(home, ".pi", "agent");
  const modelsPath = await bridge.joinPath(piDir, "models.json");
  const settingsPath = await bridge.joinPath(piDir, "settings.json");
  const s = parsePiStatus(await bridge.readFileOrEmpty(modelsPath), await bridge.readFileOrEmpty(settingsPath), cfg.provider);
  // 插件管理的情况:models.json 里没有本 app 的 provider,但插件的 custom-providers.json 指向同一网关
  const plugin = s.providerConfigured ? null : await readPiPluginProvider();
  const expected = await expectedBaseUrlFor("pi", cfg);
  const viaPlugin = plugin && (plugin.name === cfg.provider || normUrl(plugin.baseUrl) === normUrl(expected)) ? plugin : null;
  return [
    `Pi 配置: ${piDir}`,
    `models.json: ${s.modelsExists ? "存在" : "缺失"}`,
    viaPlugin
      ? `provider ${cfg.provider}: 已配置(由 pi-agent-dispenser 管理;插件 provider=${viaPlugin.name}, baseURL=${viaPlugin.baseUrl})`
      : `provider ${cfg.provider}: ${s.providerConfigured ? `已配置(${s.providerModels} 个模型, baseURL=${s.providerBaseUrl})` : "未配置"}`,
    ...(viaPlugin ? [`插件凭据: custom-providers.json(API Key ${viaPlugin.apiKey ? "已写入" : "缺失"})`] : []),
    `settings.json: ${s.settingsExists ? "存在" : "缺失"}`,
    `defaultProvider: ${s.defaultProvider ?? "(未设置)"}`,
    `defaultModel: ${s.defaultModel ?? "(未设置)"}`,
  ];
}

// ---------------------------------------------------------------------------
// Oh My Pi (omp)
// ---------------------------------------------------------------------------

export async function configureOmp(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.homeDir();
  const ompDir = await bridge.joinPath(home, ".omp", "agent");
  const modelsPath = await bridge.joinPath(ompDir, "models.yml");
  const configPath = await bridge.joinPath(ompDir, "config.yml");
  const resolved = buildResolvedModels(modelIds);
  const defaultModel = pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel);

  const originalModels = await bridge.readFileOrEmpty(modelsPath);
  const originalConfig = await bridge.readFileOrEmpty(configPath);
  const p1 = patchOmpModelsYml(originalModels, {
    providerName: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    models: resolved,
  });
  const p2 = patchOmpConfigYml(originalConfig, cfg.provider, defaultModel);
  // 内容无变化则不写盘、不产生备份
  const written = p1.text !== originalModels ? await bridge.writeWithBackup(modelsPath, p1.text) : null;
  const cfgWritten = p2.text !== originalConfig ? await bridge.writeWithBackup(configPath, p2.text) : null;

  const deepseekCount = resolved.filter((m) => isDeepseekModel(m.id)).length;
  const lines = [
    `models.yml: ${written ? written.path : "无变化,未写入"}`,
    `  ${p1.changes.join(", ") || "无变化"}`,
    `config.yml: ${cfgWritten ? cfgWritten.path : "无变化,未写入"}`,
    `  ${p2.changes.join(", ") || "无变化"}`,
  ];
  if (deepseekCount > 0) lines.push(`DeepSeek 模型 ${deepseekCount} 个:已应用官方特配(thinking 等级 + 完整 compat 块)`);
  lines.push(`使用: omp --model ${cfg.provider}/${defaultModel}`);
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: [...p1.changes, ...p2.changes], lines };
}

export async function ompStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.homeDir();
  const ompDir = await bridge.joinPath(home, ".omp", "agent");
  const modelsPath = await bridge.joinPath(ompDir, "models.yml");
  const configPath = await bridge.joinPath(ompDir, "config.yml");
  const s = parseOmpStatus(await bridge.readFileOrEmpty(modelsPath), await bridge.readFileOrEmpty(configPath), cfg.provider);
  const cli = await detectAgentCli("omp");
  return [
    `omp 配置目录: ${ompDir}`,
    `models.yml: ${s.modelsExists ? "存在" : "缺失"}`,
    `provider ${cfg.provider}: ${s.providerConfigured ? `已配置(${s.providerModels} 个模型, baseUrl=${s.providerBaseUrl})` : "未配置"}`,
    `config.yml: ${s.configExists ? "存在" : "缺失"}`,
    `modelRoles.default: ${s.defaultRole ?? "(未设置)"}`,
    `omp CLI: ${cli ?? "未检测到"}`,
  ];
}

// ---------------------------------------------------------------------------
// OpenCode
// ---------------------------------------------------------------------------

export async function configureOpenCode(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.opencodeHome();
  const dataHome = await bridge.opencodeDataHome();
  const configPath = await bridge.joinPath(home, "opencode.json");
  const authPath = await bridge.joinPath(dataHome, "auth.json");
  const resolved = buildResolvedModels(modelIds);
  const defaultModel = pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel);

  const originalJson = await bridge.readFileOrEmpty(configPath);
  const originalAuth = await bridge.readFileOrEmpty(authPath);
  const p1 = patchOpenCodeConfig(originalJson, {
    providerName: cfg.provider,
    displayName: cfg.displayName || cfg.provider,
    baseUrl: cfg.baseUrl,
    models: resolved,
    defaultModel,
  });
  const p2 = patchOpenCodeAuth(originalAuth, cfg.provider, cfg.apiKey);
  // 内容无变化则不写盘、不产生备份
  const w1 = p1.text !== originalJson ? await bridge.writeWithBackup(configPath, p1.text) : null;
  const w2 = p2.text !== originalAuth ? await bridge.writeSecret(authPath, p2.text) : authPath;

  const lines = [
    `opencode.json: ${w1 ? w1.path : "无变化,未写入"}`,
    `  ${p1.changes.join(", ") || "无变化"}`,
    `auth.json: ${w2}`,
    `  ${p2.changes.join(", ") || "无变化"}`,
    `使用: opencode 内 /models 选 ${cfg.provider}/<模型>(默认 ${cfg.provider}/${defaultModel}),重启 opencode 生效`,
  ];
  if (w1?.backup) lines.push(`备份: ${w1.backup}`);
  return { changes: [...p1.changes, ...p2.changes], lines };
}

export async function opencodeStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.opencodeHome();
  const dataHome = await bridge.opencodeDataHome();
  const configPath = await bridge.joinPath(home, "opencode.json");
  const authPath = await bridge.joinPath(dataHome, "auth.json");
  const s = parseOpenCodeStatus(await bridge.readFileOrEmpty(configPath), await bridge.readFileOrEmpty(authPath), cfg.provider);
  const cli = await detectAgentCli("opencode");
  return [
    `OpenCode 配置目录: ${home}`,
    `opencode.json: ${s.configExists ? "存在" : "缺失"}`,
    `provider ${cfg.provider}: ${s.providerConfigured ? `已配置(${s.providerModels} 个模型, baseURL=${s.providerBaseUrl})` : "未配置"}`,
    `auth.json: ${s.authExists ? "存在" : "缺失"}(${s.keySet ? "密钥已写入" : "密钥缺失"})`,
    `model: ${s.model ?? "(未设置)"}`,
    `opencode CLI: ${cli ?? "未检测到"}`,
  ];
}

// ---------------------------------------------------------------------------
// WorkBuddy / CodeBuddy(models.json)
// ---------------------------------------------------------------------------

/** 条目归属标记:客户端把 vendor 当「供应商」展示名,也是本工具改写/统计的唯一依据。 */
function buddyVendor(cfg: bridge.AppConfig): string {
  return cfg.displayName || cfg.provider;
}

/** models.json 路径:WorkBuddy → ~/.workbuddy,CodeBuddy → ~/.codebuddy(客户端 dataFolderName)。 */
async function buddyModelsPath(kind: BuddyKind): Promise<string> {
  const dir = kind === "workbuddy" ? ".workbuddy" : ".codebuddy";
  return await bridge.joinPath(await bridge.homeDir(), dir, "models.json");
}

const BUDDY_LABEL: Record<BuddyKind, string> = { workbuddy: "WorkBuddy", codebuddy: "CodeBuddy" };

export async function configureBuddy(kind: BuddyKind, cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const label = BUDDY_LABEL[kind];
  const path = await buddyModelsPath(kind);
  const resolved = buildResolvedModels(modelIds);
  const original = await bridge.readFileOrEmpty(path);
  const patched = patchBuddyModels(original, {
    kind,
    vendor: buddyVendor(cfg),
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    models: resolved,
    path,
  });
  // 内容无变化则不写盘、不产生备份
  const written = patched.text !== original ? await bridge.writeWithBackup(path, patched.text) : null;

  const lines = [
    `models.json: ${written ? written.path : "无变化,未写入"}`,
    `  ${patched.changes.join(", ") || "无变化"}`,
    `条目 url: ${chatCompletionsUrl(cfg.baseUrl)}(客户端要求完整 /chat/completions 地址)`,
    `API Key 明文写入每条目(官方 schema 要求实际密钥值,不支持环境变量名)`,
    `${label}:1 秒内热加载 models.json,无需重启`,
  ];
  if (kind === "codebuddy") {
    lines.push("availableModels: 已存在且非空时自动追加本次模型 id(空/缺省 = 下拉显示全部)");
  }
  if (kind === "workbuddy") {
    const legacy = await bridge.joinPath(await bridge.homeDir(), ".codebuddy", "models.json");
    if (await bridge.exists(legacy)) {
      lines.push(`注意: 旧路径 ${legacy} 也存在(WorkBuddy 会读它),本工具只写 ~/.workbuddy/models.json`);
    }
  }
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: patched.changes, lines };
}

export async function buddyStatus(kind: BuddyKind, cfg: bridge.AppConfig): Promise<string[]> {
  const label = BUDDY_LABEL[kind];
  const path = await buddyModelsPath(kind);
  const vendor = buddyVendor(cfg);
  const s = parseBuddyStatus(await bridge.readFileOrEmpty(path), vendor);
  const lines = [
    `${label} 配置: ${path}`,
    `models.json: ${s.exists ? `存在(顶层${s.shape === "array" ? "裸数组" : "对象信封"})` : "缺失(首次「配置」时创建)"}`,
    `本工具条目(vendor=${vendor}): ${s.managed} 个`,
    `  base: ${s.baseUrl ?? "(无)"}(条目内写完整 /chat/completions)`,
    `  API Key: ${s.apiKeySet && s.apiKey ? `${maskToken(s.apiKey)}(明文存于条目)` : "(未写入)"}`,
  ];
  if (kind === "codebuddy") {
    lines.push(`availableModels: ${s.availableModels === null ? "未设置(下拉显示全部模型)" : `${s.availableModels} 个 id(非空 = 只显示这些)`}`);
  }
  if (s.foreignSameId > 0) {
    lines.push(`警告: ${s.foreignSameId} 个模型 id 被同 id 的外来条目占用,客户端可能用的是那一条`);
  }
  if (kind === "workbuddy") {
    const legacy = await bridge.joinPath(await bridge.homeDir(), ".codebuddy", "models.json");
    lines.push(`旧路径 ${legacy}: ${(await bridge.exists(legacy)) ? "存在(WorkBuddy 也会读,本工具不写)" : "不存在"}`);
  }
  lines.push("客户端只支持 OpenAI 兼容协议;如网关需要自定义路径,在客户端里另开「自定义协议」开关");
  return lines;
}

/** 刷新:只合并模型条目,url / apiKey 沿用文件现值。 */
export async function planRefreshBuddy(kind: BuddyKind, cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const label = BUDDY_LABEL[kind];
  const path = await buddyModelsPath(kind);
  const r = patchBuddyModelList(await bridge.readFileOrEmpty(path), {
    kind,
    vendor: buddyVendor(cfg),
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    models: buildResolvedModels(modelIds),
    path,
  });
  if (r.managed === 0) return skipPlan(label, `models.json 无本工具条目(vendor=${buddyVendor(cfg)},先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(label);
  return {
    agent: label,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(path, r.text);
      return [`models.json 已更新(${written.path})${backupSuffix(written)}`];
    },
  };
}

// ---------------------------------------------------------------------------
// Hermes(~/.hermes/config.yaml)
// ---------------------------------------------------------------------------

function toHermesModels(modelIds: string[]): { id: string; contextLength: number; supportsVision: boolean }[] {
  return buildResolvedModels(modelIds).map((m) => ({
    id: m.id,
    contextLength: m.contextWindow,
    supportsVision: m.input.includes("image"),
  }));
}

export async function configureHermes(cfg: bridge.AppConfig, modelIds: string[]): Promise<FlowResult> {
  const home = await bridge.hermesHome();
  const configPath = await bridge.joinPath(home, "config.yaml");
  const resolved = buildResolvedModels(modelIds);
  const original = await bridge.readFileOrEmpty(configPath);
  const patched = patchHermesConfig(original, {
    providerName: cfg.provider,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    defaultModel: pickDefaultModel(resolved.map((m) => m.id), cfg.defaultModel),
    models: toHermesModels(modelIds),
  });
  // 内容无变化则不写盘、不产生备份
  const written = patched.text !== original ? await bridge.writeWithBackup(configPath, patched.text) : null;

  const lines = [
    `config.yaml: ${written ? written.path : "无变化,未写入"}`,
    `  ${patched.changes.join(", ") || "无变化"}`,
    `providers.${cfg.provider}: base_url + api_key 明文 + transport=chat_completions`,
    `model.provider/default 已指向本网关(新会话生效;当前会话内用 /model 切换)`,
    `只改主模型槽位:auxiliary 各槽位与 fallback_providers 保持原样`,
    ...patched.warnings,
  ];
  const backupNote = backupLine(written);
  if (backupNote) lines.push(backupNote);
  return { changes: patched.changes, lines };
}

export async function hermesStatus(cfg: bridge.AppConfig): Promise<string[]> {
  const home = await bridge.hermesHome();
  const configPath = await bridge.joinPath(home, "config.yaml");
  const s = parseHermesStatus(await bridge.readFileOrEmpty(configPath), cfg.provider);
  const cli = await detectAgentCli("hermes");
  return [
    `Hermes home: ${home}`,
    `config.yaml: ${s.configExists ? "存在" : "缺失(首次「配置」时创建)"}`,
    `providers.${cfg.provider}: ${s.providerConfigured ? `已配置(${s.modelCount} 个模型)` : "未配置"}`,
    `  base_url: ${s.baseUrl ?? "(无)"}`,
    `  api_key: ${s.apiKeySet ? "已写入(明文)" : s.credentialVia === "key_env" ? "由 key_env 提供(不在文件里)" : s.credentialVia === "key_cmd" ? "由 key_cmd 提供" : "(未写入)"}`,
    `  传输: ${s.wireMode ?? "(未设置,默认 chat_completions)"}`,
    `model.provider: ${s.defaultProvider ?? "(未设置)"}`,
    `model.default: ${s.defaultModel ?? "(未设置)"}`,
    `model.base_url: ${s.modelBaseUrl ? s.modelBaseUrl : "(空,由 provider 段提供端点)"}`,
    `hermes CLI: ${cli ?? "未检测到(官方安装器装到 ~/.local/bin/hermes)"}`,
  ];
}

/** 刷新:只合并 providers.<name>.models,base_url / api_key / model.* 不动。 */
export async function planRefreshHermes(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "Hermes";
  const configPath = await bridge.joinPath(await bridge.hermesHome(), "config.yaml");
  const r = patchHermesModelList(await bridge.readFileOrEmpty(configPath), cfg.provider, toHermesModels(modelIds), cfg.defaultModel);
  if (!r.providerFound) return skipPlan(agent, `config.yaml 无 providers.${cfg.provider}(先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(configPath, r.text);
      return [`config.yaml 已更新(${written.path})${backupSuffix(written)}`];
    },
  };
}

// ---------------------------------------------------------------------------
// MCP 工具:内置 DeepSeek 联网搜索(--mcp-search) → 各 Agent 的 MCP 配置文件
// ---------------------------------------------------------------------------

/** settings.json 解析结果的展示文案(Claude Code 只认严格 JSON)。 */
export const JSON_STRICTNESS_LABEL: Record<JsonStrictness, string> = {
  empty: "缺失/空文件",
  strict: "严格 JSON(可被 Claude Code 读取)",
  jsonc: "含尾逗号或注释 —— Claude Code 会整份跳过,点「配置」重写",
  broken: "不是合法 JSON —— Claude Code 会整份跳过,请先修正",
};

export type McpTarget = McpFormat;

/** 并列的两个 MCP 工具:联网搜索(deepseek-search)与文生图(axon-image)。 */
export type McpKind = "search" | "image";

/** 支持写入 MCP 的客户端(dsh 走 cordis.patch.yml 的 insert 补丁,与模型写入互不影响)。 */
export const MCP_TARGETS: { tool: McpTarget; label: string }[] = [
  { tool: "codex", label: "Codex" },
  { tool: "claude", label: "Claude Code" },
  { tool: "pi", label: "Pi agent" },
  { tool: "omp", label: "Oh My Pi" },
  { tool: "opencode", label: "OpenCode" },
  { tool: "grok", label: "Grok" },
  { tool: "hermes", label: "Hermes" },
  { tool: "dsh", label: "dsh" },
  { tool: "workbuddy", label: "WorkBuddy" },
  { tool: "codebuddy", label: "CodeBuddy" },
];

async function mcpFilePath(tool: McpTarget): Promise<string> {
  const home = await bridge.homeDir();
  switch (tool) {
    case "codex":
      return await bridge.joinPath(await bridge.codexHome(), "config.toml");
    case "grok":
      return await bridge.joinPath(await bridge.grokHome(), "config.toml");
    // Claude Code 的 MCP 不在 settings.json:user scope 存在 ~/.claude.json 顶层 mcpServers
    case "claude":
      return await bridge.joinPath(home, ".claude.json");
    case "pi":
      return await bridge.joinPath(home, ".pi", "agent", "mcp.json");
    case "omp":
      return await bridge.joinPath(home, ".omp", "agent", "mcp.json");
    case "opencode":
      return await bridge.joinPath(await bridge.opencodeHome(), "opencode.json");
    case "hermes":
      return await bridge.joinPath(await bridge.hermesHome(), "config.yaml");
    // dsh 没有原生 MCP 配置文件:MCP 实例走官方组合层(cordis.patch.yml 的 - insert:)
    case "dsh":
      return await bridge.joinPath(await bridge.dshHome(), "cordis.patch.yml");
    // WorkBuddy 桌面端读 ~/.workbuddy/mcp.json;CodeBuddy CLI 的用户级 MCP 是带点的
    // ~/.codebuddy/.mcp.json(实测 `codebuddy mcp add-json -s user` 就写这里),两者差一个点。
    case "workbuddy":
      return await bridge.joinPath(home, ".workbuddy", "mcp.json");
    case "codebuddy":
      return await bridge.joinPath(home, ".codebuddy", ".mcp.json");
  }
}

let selfExePathCache: Promise<string> | null = null;

/** app 自身可执行文件路径(缓存;失败不缓存)。 */
function mcpExePath(): Promise<string> {
  if (!selfExePathCache) {
    selfExePathCache = bridge.selfExePath().catch((e) => {
      selfExePathCache = null;
      throw e;
    });
  }
  return selfExePathCache;
}

function mcpServerName(kind: McpKind): string {
  return kind === "search" ? MCP_DEEPSEEK_SERVER : MCP_IMAGE_SERVER;
}

function mcpBases(kind: McpKind, baseUrl: string): string[] {
  return kind === "search" ? toolBaseCandidates(baseUrl) : imageBaseCandidates(baseUrl);
}

async function mcpWant(cfg: bridge.AppConfig, base: string, kind: McpKind = "search"): Promise<McpServerSpec> {
  const exePath = await mcpExePath();
  if (kind === "image") {
    return imageSpec({ apiKey: cfg.apiKey, imagesBase: base, name: MCP_IMAGE_SERVER, exePath });
  }
  return deepseekSpec({ apiKey: cfg.apiKey, toolsBase: base, name: MCP_DEEPSEEK_SERVER, exePath });
}

/** 探测网关的 /tools 端点:按候选顺序试,404 继续下一个,401/402/429 视为「端点存在」。 */
export async function probeMcpGateway(
  cfg: bridge.AppConfig,
): Promise<{ base: string; ok: boolean; note: string }> {
  const candidates = toolBaseCandidates(cfg.baseUrl);
  if (candidates.length === 0) throw new Error("当前连接没有 Base URL,无法推导工具端点");
  if (!cfg.apiKey) throw new Error("当前连接缺少 API Key");
  const tried: string[] = [];
  let lastError = "";
  for (const base of candidates) {
    tried.push(base);
    let r: bridge.ToolsProbe;
    try {
      r = await bridge.probeToolsEndpoint(base, cfg.apiKey);
    } catch (e) {
      // 网络层失败(内网不可达/证书/DNS):换下一个候选,不要中断写入流程
      lastError = e instanceof Error ? e.message : String(e);
      continue;
    }
    if (r.ok) return { base, ok: true, note: `端点可用${r.sample ? `(${r.sample})` : ""}` };
    if (r.status !== 404) {
      // 结果不是 404:说明路径存在,只是鉴权/额度/限流问题;按该路径继续写,交由 Agent 侧报错
      return { base, ok: false, note: `HTTP ${r.status}${r.message ? `: ${r.message}` : ""}` };
    }
  }
  return {
    base: candidates[0],
    ok: false,
    note: lastError ? `探测失败: ${lastError}(已试 ${tried.join("、")})` : `所有候选端点都返回 404(已试 ${tried.join("、")})`,
  };
}

/** 探测网关的生图端点(GET {base}/images/generations;路由存在时 FastAPI 返回 405)。 */
export async function probeImageGateway(
  cfg: bridge.AppConfig,
): Promise<{ base: string; ok: boolean; note: string }> {
  const candidates = imageBaseCandidates(cfg.baseUrl);
  if (candidates.length === 0) throw new Error("当前连接没有 Base URL,无法推导生图端点");
  if (!cfg.apiKey) throw new Error("当前连接缺少 API Key");
  const tried: string[] = [];
  let lastError = "";
  for (const base of candidates) {
    tried.push(base);
    let r: bridge.ToolsProbe;
    try {
      r = await bridge.probeImagesEndpoint(`${base}/images/generations`, cfg.apiKey);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      continue;
    }
    if (r.ok) return { base, ok: true, note: `端点可用${r.message ? `(${r.message})` : ""}` };
    if (r.status !== 404) {
      return { base, ok: false, note: `HTTP ${r.status}${r.message ? `: ${r.message}` : ""}` };
    }
  }
  return {
    base: candidates[0],
    ok: false,
    note: lastError ? `探测失败: ${lastError}(已试 ${tried.join("、")})` : `所有候选端点都返回 404(已试 ${tried.join("、")})`,
  };
}

/** 读取某 Agent 的 MCP 接入状态(不探测网络,只比对文件)。kind 区分联网搜索 / 文生图。 */
export async function detectMcp(tool: McpTarget, cfg: bridge.AppConfig, kind: McpKind = "search"): Promise<McpEntryCheck> {
  const bases = mcpBases(kind, cfg.baseUrl);
  const want = await mcpWant(cfg, bases[0] ?? "", kind);
  const text = await bridge.readFileOrEmpty(await mcpFilePath(tool));
  const entry = readMcpEntry(text, mcpServerName(kind), tool);
  const check = kind === "search" ? checkMcpEntry(entry, want, bases) : checkImageEntry(entry, want, bases);
  // ~/.claude.json 是 Claude Code 的状态文件,它只认严格 JSON:容错解析读得到 ≠ Claude 读得到
  if (tool === "claude") {
    const st = jsonStrictness(text);
    if (st === "jsonc" || st === "broken") {
      return {
        ...check,
        state: check.state === "ok" ? "stale" : check.state,
        detail: `${check.detail};~/.claude.json 不是严格 JSON,Claude Code 会整份跳过`,
      };
    }
  }
  return check;
}

/** 写入单个 Agent。base 由调用方统一探测后传入,避免批量写入时重复探测。 */
export async function configureMcp(
  tool: McpTarget,
  cfg: bridge.AppConfig,
  base: string,
  kind: McpKind = "search",
): Promise<FlowResult> {
  const label = MCP_TARGETS.find((t) => t.tool === tool)?.label ?? tool;
  if (!cfg.baseUrl || !cfg.apiKey) throw new Error("先完成网关连接(Base URL + API Key),MCP 凭据沿用当前连接");
  const path = await mcpFilePath(tool);
  const original = await bridge.readFileOrEmpty(path);
  const spec = await mcpWant(cfg, base, kind);
  // 文件里写的可能是候选里的另一条(如 /v1/tools 别名):命中任一候选就算一致,避免每次重写
  const bases = mcpBases(kind, cfg.baseUrl);
  const entry = readMcpEntry(original, mcpServerName(kind), tool);
  const checkBases = bases.includes(base) ? bases : [base, ...bases];
  const now = kind === "search" ? checkMcpEntry(entry, spec, checkBases) : checkImageEntry(entry, spec, checkBases);
  const tag = kind === "image" ? "[文生图] " : "";
  if (now.state === "ok") return { changes: [], lines: [`${tag}${label}: 已是最新,未写入(${path})`] };

  // 生图请求耗时可达几十秒:codex 的 MCP 默认工具超时 60s 会被截断,显式放宽到 300s。
  const patched = patchMcp(original, spec, tool, kind === "image" ? { toolTimeoutSec: 300 } : undefined);
  const written = await bridge.writeWithBackup(path, patched.text);
  return {
    changes: patched.changes,
    lines: [
      `${tag}${label}: ${path}`,
      `  ${patched.changes.join(", ") || "无变化"}`,
      `  ${spec.command} ${spec.args.join(" ")} · 端点 ${base} · 复用当前连接 Key`,
      // Claude Code 把 MCP 存在状态文件 ~/.claude.json:运行中的实例退出时会回写内存副本
      ...(tool === "claude" ? ["  提示:Claude Code 正在运行的话,退出时可能覆盖该文件;写完请重启该会话"] : []),
      ...(backupLine(written) ? [backupLine(written)!] : []),
    ],
  };
}

/** 批量写入:onlyConfigured=true 时跳过「模型配置未接入」的 Agent,避免脏化未用的工具。 */
export async function configureMcpAll(
  cfg: bridge.AppConfig,
  onlyConfigured = true,
  kind: McpKind = "search",
): Promise<FlowResult & { base: string; probeOk: boolean; probeNote: string }> {
  const probe = kind === "search" ? await probeMcpGateway(cfg) : await probeImageGateway(cfg);
  const changes: string[] = [];
  const endpointName = kind === "search" ? "工具端点" : "生图端点";
  const toolName = kind === "search" ? "web_search" : "generate_image";
  const tag = kind === "image" ? "[文生图] " : "";
  const lines: string[] = [`${endpointName}: ${probe.base} —— ${probe.note}`];
  if (!probe.ok) lines.push(`  ⚠ 端点探测未通过:仍按该地址写入,请到 Agent 里确认 ${toolName} 是否可用`);
  for (const { tool, label } of MCP_TARGETS) {
    if (onlyConfigured) {
      const st = await detectAgentConfig(tool, cfg).catch(() => null);
      if (!st || st.state === "missing") {
        lines.push(`${tag}${label}: 跳过(模型配置未接入本 app)`);
        continue;
      }
    }
    try {
      const r = await configureMcp(tool, cfg, probe.base, kind);
      changes.push(...r.changes);
      lines.push(...r.lines);
    } catch (e) {
      lines.push(`${tag}${label}: 失败 —— ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { changes, lines, base: probe.base, probeOk: probe.ok, probeNote: probe.note };
}

/** 从单个 Agent 移除本工具写入的 MCP 条目(非本工具写入的同名条目同样会被识别,按名字删除)。 */
export async function removeMcp(tool: McpTarget, kind: McpKind = "search"): Promise<FlowResult> {
  const path = await mcpFilePath(tool);
  const original = await bridge.readFileOrEmpty(path);
  const tag = kind === "image" ? "[文生图] " : "";
  if (!original.trim()) return { changes: [], lines: [`${tag}${tool}: 文件不存在,无需移除`] };
  const removed = removeMcpEntry(original, mcpServerName(kind), tool);
  if (removed.text === original) return { changes: [], lines: [`${tag}${tool}: 未写入过,跳过`] };
  const written = await bridge.writeWithBackup(path, removed.text);
  const label = MCP_TARGETS.find((t) => t.tool === tool)?.label ?? tool;
  return {
    changes: removed.changes,
    lines: [`${tag}${label}: ${removed.changes.join(", ")}(保留其它 MCP server)`, ...(backupLine(written) ? [backupLine(written)!] : [])],
  };
}

export async function removeMcpAll(kind: McpKind = "search"): Promise<FlowResult> {
  const changes: string[] = [];
  const lines: string[] = [];
  for (const { tool } of MCP_TARGETS) {
    try {
      const r = await removeMcp(tool, kind);
      changes.push(...r.changes);
      lines.push(...r.lines);
    } catch (e) {
      lines.push(`${tool}: 失败 —— ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { changes, lines };
}

// ---------------------------------------------------------------------------
// 备份还原(所有工具)
// ---------------------------------------------------------------------------

export type BackupInfo = { path: string; name: string; size: number; mtimeMs: number };
export type RestoreTarget = { id: string; label: string; path: string };

/** 各工具可还原的文件目标。 */
export async function getRestoreTargets(tool: string): Promise<RestoreTarget[]> {
  const home = await bridge.homeDir();
  const codexH = await bridge.codexHome();
  const reasonixH = await bridge.reasonixHome();
  const dshH = await bridge.dshHome();
  const claudeH = await bridge.joinPath(home, ".claude");
  const piH = await bridge.joinPath(home, ".pi", "agent");
  switch (tool) {
    case "codex":
      return [
        { id: "codex-config", label: "Codex config.toml", path: await bridge.joinPath(codexH, "config.toml") },
        { id: "codex-models", label: "Codex models.json", path: await bridge.joinPath(codexH, "models.json") },
      ];
    case "reasonix":
      return [{ id: "reasonix-config", label: "Reasonix config.toml", path: await bridge.joinPath(reasonixH, "config.toml") }];
    case "dsh":
      return [{ id: "dsh-settings", label: "dsh settings.yaml", path: await bridge.joinPath(dshH, "settings.yaml") }];
    case "grok":
      {
        const grokH = await bridge.grokHome();
        return [{ id: "grok-config", label: "Grok config.toml", path: await bridge.joinPath(grokH, "config.toml") }];
      }
    case "workbuddy":
      return [{ id: "workbuddy-models", label: "WorkBuddy models.json", path: await buddyModelsPath("workbuddy") }];
    case "codebuddy":
      return [{ id: "codebuddy-models", label: "CodeBuddy models.json", path: await buddyModelsPath("codebuddy") }];
    case "hermes":
      return [
        {
          id: "hermes-config",
          label: "Hermes config.yaml",
          path: await bridge.joinPath(await bridge.hermesHome(), "config.yaml"),
        },
      ];
    case "claude":
      return [{ id: "claude-settings", label: "Claude settings.json", path: await bridge.joinPath(claudeH, "settings.json") }];
    case "pi":
      return [
        { id: "pi-models", label: "Pi models.json", path: await bridge.joinPath(piH, "models.json") },
        { id: "pi-settings", label: "Pi settings.json", path: await bridge.joinPath(piH, "settings.json") },
      ];
    case "omp":
      {
        const ompH = await bridge.joinPath(home, ".omp", "agent");
        return [
          { id: "omp-models", label: "omp models.yml", path: await bridge.joinPath(ompH, "models.yml") },
          { id: "omp-config", label: "omp config.yml", path: await bridge.joinPath(ompH, "config.yml") },
        ];
      }
    case "opencode":
      {
        const opencodeH = await bridge.opencodeHome();
        return [{ id: "opencode-config", label: "OpenCode opencode.json", path: await bridge.joinPath(opencodeH, "opencode.json") }];
      }
    default:
      return [];
  }
}

/** 列出某目标文件的所有备份(.bak-*),按时间倒序。 */
export async function listBackups(targetPath: string): Promise<BackupInfo[]> {
  const dir = bridge.dirnamePath(targetPath);
  const base = bridge.basenamePath(targetPath);
  const files = await bridge.readDir(dir);
  const out: BackupInfo[] = [];
  for (const f of files) {
    if (f.isFile && f.name.startsWith(`${base}.bak-`)) {
      out.push({ path: await bridge.joinPath(dir, f.name), name: f.name, size: f.size, mtimeMs: f.mtimeMs });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 用备份覆盖目标:当前文件先备份为 .bak-pre-restore-<ts>。 */
export async function restoreBackup(targetPath: string, backupPath: string): Promise<{ path: string; backup?: string }> {
  const content = await bridge.readFile(backupPath);
  return await applyBackupContent(targetPath, content);
}

/** 用指定内容覆盖目标(查看/编辑弹窗的「应用」用):当前文件先备份为 .bak-pre-restore-<ts>。 */
export async function applyBackupContent(targetPath: string, content: string): Promise<{ path: string; backup?: string }> {
  let backup: string | undefined;
  const current = await bridge.readFileOrEmpty(targetPath);
  if (current) {
    backup = `${targetPath}.bak-pre-restore-${timestamp()}`;
    await bridge.writeFile(backup, current);
  }
  await bridge.writeFile(targetPath, content);
  return { path: targetPath, backup };
}

/** 重命名备份文件(同目录内),目标已存在时报错。返回新路径。 */
export async function renameBackup(oldPath: string, newName: string): Promise<string> {
  const dir = bridge.dirnamePath(oldPath);
  const newPath = await bridge.joinPath(dir, newName);
  if (await bridge.exists(newPath)) throw new Error("同名文件已存在");
  await bridge.renameFile(oldPath, newPath);
  return newPath;
}

/** 规划清理某目标文件的自动备份:按时间保留最近 keep 个,其余列出(手动重命名的备份不动)。 */
export async function planBackupCleanup(targetPath: string, keep = BACKUP_KEEP_AUTO): Promise<BackupInfo[]> {
  const backups = await listBackups(targetPath);
  return pickStaleAutoBackups(backups, bridge.basenamePath(targetPath), keep);
}

/** 删除备份文件(清理用),返回删除数量。 */
export async function deleteBackups(paths: string[]): Promise<number> {
  for (const p of paths) await bridge.deleteFile(p);
  return paths.length;
}

// ---------------------------------------------------------------------------
// Doubao 过滤(全局开关,默认开启;参考插件 CODEX_EXCLUDED_MODELS 团队排除名单)
// ---------------------------------------------------------------------------

/** 是否为 Doubao 系模型。 */
export function isDoubaoModel(id: string): boolean {
  return /doubao/i.test(id);
}

/** 按开关过滤模型列表。 */
export function filterDoubao(models: string[], exclude: boolean): string[] {
  return exclude ? models.filter((id) => !isDoubaoModel(id)) : models;
}

// ---------------------------------------------------------------------------
// 刷新模型(仅更新模型列表):只写模型派生部分,base_url / 密钥 / 默认模型一律不动
// ---------------------------------------------------------------------------

/** 单个 agent 的刷新计划(先读配置算变更,确认后 apply 写入;skip 非空表示跳过)。 */
export type ModelsRefreshPlan = {
  agent: string;
  changes: string[];
  skip?: string;
  apply: () => Promise<string[]>;
};

function skipPlan(agent: string, reason: string): ModelsRefreshPlan {
  return { agent, changes: [], skip: reason, apply: async () => [] };
}

function noChangePlan(agent: string): ModelsRefreshPlan {
  return { agent, changes: [], apply: async () => [] };
}

/** Codex:只刷新 ~/.codex/models.json(不碰 config.toml,不启动/不触碰转换代理)。
 *  listed 缺省时按 profile 记忆(memory)/现有 models.json 推导可见集合(上限 CODX_MAX_LISTED_MODELS)。 */
export async function planRefreshCodex(
  cfg: bridge.AppConfig,
  modelIds: string[],
  listed?: string[],
  memory?: { listed?: string[]; known?: string[] },
): Promise<ModelsRefreshPlan> {
  const agent = "Codex";
  const home = await bridge.codexHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const modelsPath = await bridge.joinPath(home, "models.json");
  const cfgText = await bridge.readFileOrEmpty(configPath);
  if (!new RegExp(`^\\[model_providers\\.${escapeRegExp(cfg.provider)}\\]\\s*$`, "m").test(cfgText)) {
    return skipPlan(agent, `未接入 ${cfg.provider} provider(先跑「配置」)`);
  }
  const resolved = buildResolvedModels(modelIds);
  const existing = await bridge.readFileOrEmpty(modelsPath);
  const listedSet = listed ?? codexListedPlanFrom(resolved, existing, cfg.defaultModel, memory).listed;
  const plan = patchCodexCatalog(resolved, cfg.provider, existing, listedSet, ownProviderNames(cfg));
  // 残留 provider 的 config.toml 段一并清理(与目录条目同一次判定,见 patchCodexCatalog)
  const sectionPlan = plan.orphanProviders.length > 0 ? removeModelProviderSections(cfgText, plan.orphanProviders) : { text: cfgText, removed: [] };
  if (plan.unchanged && sectionPlan.removed.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: [`models.json(${resolved.length} 个模型,可见 ${listedSet.length} / 隐藏 ${resolved.length - listedSet.length})`, ...plan.changes],
    apply: async () => {
      const lines: string[] = [];
      if (!plan.unchanged) {
        const written = await bridge.writeWithBackup(modelsPath, plan.text);
        lines.push(`models.json 已更新(${written.path})` + backupSuffix(written));
      }
      if (sectionPlan.removed.length > 0) {
        const w = await bridge.writeWithBackup(configPath, sectionPlan.text);
        lines.push(`config.toml 残留 provider 段已清理:${sectionPlan.removed.join(", ")}(${w.path})` + backupSuffix(w));
      }
      return lines;
    },
  };
}

/** dsh:只刷新 llm-pi-ai.providers.<name> 的 models(条目按 id 合并)。 */
export async function planRefreshDsh(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "dsh";
  const home = await bridge.dshHome();
  const settingsPath = await bridge.joinPath(home, "settings.yaml");
  const r = patchDshProviderModels(await bridge.readFileOrEmpty(settingsPath), {
    providerName: cfg.provider,
    models: toDshEntries(buildResolvedModels(modelIds)),
  });
  if (!r.providerFound) return skipPlan(agent, `settings.yaml 无 providers.${cfg.provider}(先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(settingsPath, r.text);
      return [`settings.yaml 已更新(${written.path})` + backupSuffix(written)];
    },
  };
}

/** omp:只刷新 providers.<name> 的 models。 */
export async function planRefreshOmp(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "omp";
  const home = await bridge.homeDir();
  const modelsPath = await bridge.joinPath(home, ".omp", "agent", "models.yml");
  const r = patchOmpModelsList(await bridge.readFileOrEmpty(modelsPath), {
    providerName: cfg.provider,
    models: buildResolvedModels(modelIds),
  });
  if (!r.providerFound) return skipPlan(agent, `models.yml 无 providers.${cfg.provider}(先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(modelsPath, r.text);
      return [`models.yml 已更新(${written.path})` + backupSuffix(written)];
    },
  };
}

/** Reasonix:只刷新 [[providers]] 的 models + model_overrides。 */
export async function planRefreshReasonix(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "Reasonix";
  const home = await bridge.reasonixHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const resolved = buildResolvedModels(modelIds);
  const modelContexts: Record<string, number> = {};
  for (const m of resolved) modelContexts[m.id] = m.contextWindow;
  const r = patchReasonixModels(await bridge.readFileOrEmpty(configPath), {
    providerName: cfg.provider,
    modelIds: resolved.map((m) => m.id),
    modelContexts,
  });
  if (!r.providerFound) return skipPlan(agent, `config.toml 无 [[providers]] ${cfg.provider}(先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(configPath, r.text);
      return [`config.toml 已更新(${written.path})` + backupSuffix(written)];
    },
  };
}

/** OpenCode:只刷新 provider.<name>.models。 */
export async function planRefreshOpenCode(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "OpenCode";
  const home = await bridge.opencodeHome();
  const configPath = await bridge.joinPath(home, "opencode.json");
  const r = patchOpenCodeModels(await bridge.readFileOrEmpty(configPath), {
    providerName: cfg.provider,
    models: buildResolvedModels(modelIds),
  });
  if (!r.providerFound) return skipPlan(agent, `opencode.json 无 provider.${cfg.provider}(先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(configPath, r.text);
      return [`opencode.json 已更新(${written.path})` + backupSuffix(written)];
    },
  };
}

/** Grok:只刷新 [model.<id>] 块(provider 段与 api_key 不动;default 失效时修正)。 */
export async function planRefreshGrok(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "Grok";
  const home = await bridge.grokHome();
  const configPath = await bridge.joinPath(home, "config.toml");
  const resolved = buildResolvedModels(modelIds);
  const models = resolved.map((m) => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens }));
  const r = patchGrokModels(await bridge.readFileOrEmpty(configPath), {
    providerName: cfg.provider,
    label: cfg.displayName || cfg.provider,
    models,
  });
  if (!r.providerFound) return skipPlan(agent, `config.toml 无 [model_providers.${cfg.provider}](先跑「配置」)`);
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(configPath, r.text);
      return [`config.toml 已更新(${written.path})` + backupSuffix(written)];
    },
  };
}

/** Pi:只刷新 models.json 里本 provider 的 models(保留现有 baseUrl/API Key)。 */
export async function planRefreshPi(cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  const agent = "Pi";
  const home = await bridge.homeDir();
  const modelsPath = await bridge.joinPath(home, ".pi", "agent", "models.json");
  const text = await bridge.readFileOrEmpty(modelsPath);
  let baseUrl = cfg.baseUrl;
  let apiKey = cfg.apiKey;
  try {
    const doc = parseJsonc<{ providers?: Record<string, { baseUrl?: string; apiKey?: string }> }>(text);
    const p = doc.providers?.[cfg.provider];
    if (!p) return skipPlan(agent, `models.json 无 providers.${cfg.provider}(先跑「配置」)`);
    if (p.baseUrl) baseUrl = p.baseUrl;
    if (p.apiKey) apiKey = p.apiKey;
  } catch {
    return skipPlan(agent, "models.json 不是合法 JSON");
  }
  const r = patchPiModelsJson(text, { providerName: cfg.provider, baseUrl, apiKey, models: buildResolvedModels(modelIds) });
  if (r.changes.length === 0) return noChangePlan(agent);
  return {
    agent,
    changes: r.changes,
    apply: async () => {
      const written = await bridge.writeWithBackup(modelsPath, r.text);
      return [`models.json 已更新(${written.path})` + backupSuffix(written)];
    },
  };
}

/** 按指定模型 id 生成某 Agent 的「仅更新模型列表」计划(左侧增删改后保存用)。 */
export async function planRefreshOne(tool: string, cfg: bridge.AppConfig, modelIds: string[]): Promise<ModelsRefreshPlan> {
  switch (tool) {
    case "codex":
      // 不传 listed:沿用现有 visible/hide 状态,新增条目按上限自动归入可见集合
      return planRefreshCodex(cfg, modelIds);
    case "dsh":
      return planRefreshDsh(cfg, modelIds);
    case "omp":
      return planRefreshOmp(cfg, modelIds);
    case "reasonix":
      return planRefreshReasonix(cfg, modelIds);
    case "opencode":
      return planRefreshOpenCode(cfg, modelIds);
    case "grok":
      return planRefreshGrok(cfg, modelIds);
    case "pi":
      return planRefreshPi(cfg, modelIds);
    case "workbuddy":
      return planRefreshBuddy("workbuddy", cfg, modelIds);
    case "codebuddy":
      return planRefreshBuddy("codebuddy", cfg, modelIds);
    case "hermes":
      return planRefreshHermes(cfg, modelIds);
    default:
      return skipPlan(tool, "该 Agent 不支持在这里编辑模型");
  }
}

/** 全部目标的刷新计划(未接入的自动跳过)。codexListed 为 Codex 已确认的可见集合(可选);
 *  codexMemory 为该 profile 的可见集合记忆(未显式给出 codexListed 时用于推导)。 */
export async function planRefreshAll(
  cfg: bridge.AppConfig,
  modelIds: string[],
  codexListed?: string[],
  codexMemory?: { listed?: string[]; known?: string[] },
): Promise<ModelsRefreshPlan[]> {
  return [
    await planRefreshCodex(cfg, modelIds, codexListed, codexMemory),
    await planRefreshDsh(cfg, modelIds),
    await planRefreshOmp(cfg, modelIds),
    await planRefreshReasonix(cfg, modelIds),
    await planRefreshOpenCode(cfg, modelIds),
    await planRefreshGrok(cfg, modelIds),
    await planRefreshBuddy("workbuddy", cfg, modelIds),
    await planRefreshBuddy("codebuddy", cfg, modelIds),
    await planRefreshHermes(cfg, modelIds),
  ];
}

/** 执行刷新计划(单点失败不中断),返回每个 agent 的结果行。 */
export async function applyRefreshPlans(plans: ModelsRefreshPlan[]): Promise<string[]> {
  const lines: string[] = [];
  for (const p of plans) {
    if (p.skip || p.changes.length === 0) {
      lines.push(`- ${p.agent}: ${p.skip ?? "无变化"}`);
      continue;
    }
    try {
      lines.push(`✓ ${p.agent}: ${(await p.apply()).join("; ")}`);
    } catch (e) {
      lines.push(`✗ ${p.agent}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return lines;
}
