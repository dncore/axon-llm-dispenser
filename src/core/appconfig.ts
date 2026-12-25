// 应用自身配置:多个网关连接(profile) + 当前激活项 + 全局偏好。
// 顶层字段仍是「当前激活 profile」的视图,所有既有流程继续读 config.baseUrl / apiKey;
// profile 列表用于在多个网关之间切换。纯函数无 I/O。

export type ConfigModelRow = { id: string; ownedBy?: string };

/** Codex 用哪条路:官方账号(ChatGPT 登录,Codex 自带目录)或本 app 写入的自建网关。 */
export type CodexAccount = "official" | "custom";

/** Codex 的 base_url 取值来源:ChatGPT 兼容端点 / 常规 Base URL。 */
export type CodexBaseUrlSource = "chatgpt" | "base";

/** 一套可切换的网关连接。 */
export type GatewayProfile = {
  id: string;
  /** 写入各工具的 provider 路由名。 */
  provider: string;
  /** 展示名(列表与各工具里的显示名)。 */
  displayName: string;
  baseUrl: string;
  apiKey: string;
  /** Anthropic 兼容端点(Claude 用);留空时自动从 baseUrl 推导。 */
  anthropicBaseUrl: string;
  /** ChatGPT 兼容端点(Codex 用);留空时与 baseUrl 一致,仅用于 Codex 的 base_url。 */
  chatgptBaseUrl: string;
  /** Codex 上次选择的端点来源;缺省自动(有 ChatGPT 兼容端点用它,否则用 Base URL)。 */
  codexBaseUrlSource?: CodexBaseUrlSource;
  defaultModel: string;
  models?: ConfigModelRow[];
  /** 左侧模型列表里勾选的模型 id(undefined = 全选;[] = 全不选)。 */
  selectedModels?: string[];
  codexListed?: string[];
  codexKnown?: string[];
};

export type AppConfig = {
  /** 全部连接(至少一条)。 */
  profiles: GatewayProfile[];
  /** 当前使用的连接 id。 */
  activeProfileId: string;
  /** 以下为激活 profile 的视图,读写保持既有流程不变。 */
  provider: string;
  displayName: string;
  baseUrl: string;
  apiKey: string;
  anthropicBaseUrl: string;
  chatgptBaseUrl: string;
  codexBaseUrlSource?: CodexBaseUrlSource;
  defaultModel: string;
  models?: ConfigModelRow[];
  /** 左侧模型列表里勾选的模型 id(undefined = 全选)。 */
  selectedModels?: string[];
  codexListed?: string[];
  codexKnown?: string[];
  /** 左侧模型列表侧边栏宽度(px);拖动列边界后记忆,缺省 520。 */
  modelsPaneWidth?: number;
  /** 「AI 应用门户」地址(飞书扫码取 API Key / 模型价格);部署期未注入时由用户填写。 */
  portalUrl?: string;
  /** Codex 账号模式:官方账号 / 自建网关(默认)。 */
  codexAccount: CodexAccount;
  /** 本 app 曾用过的 provider 路由名(含已改名的):Codex 目录归属判定用,只增不减。 */
  knownProviders: string[];
  /** 全局过滤 Doubao 系模型(默认开启,生成配置不含 doubao)。 */
  excludeDoubao: boolean;
  /** Codex Responses 转换代理(网关 /responses 对部分模型如 gpt-5.6 转换不可用时开启)。 */
  codexProxy?: { enabled: boolean; port: number };
  /** Claude Anthropic Messages → OpenAI Chat 转换代理(网关无 Anthropic 端点/需要模型映射时开启)。 */
  claudeProxy?: { enabled: boolean; port: number };
  /** 调试模式:本地只读/受控 HTTP 接口(供 MCP 等工具读取配置、日志与 Agent 状态)。 */
  debug?: { enabled: boolean; port: number };
  /** 日志面板显示格式:normal=翻译成人话(默认),raw=原始技术日志。 */
  logView: "normal" | "raw";
};

/** 本 app 的默认路由名:即使当前改名,它写下的东西仍属本 app(归属判定与残留清理用)。 */
export const DEFAULT_PROVIDER_NAME = "axon";

export function newProfileId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 新建一套空白连接(provider 名给默认值,避免用户先想名字;显示名默认留空,继承 provider)。 */
export function blankProfile(displayName = ""): GatewayProfile {
  return {
    id: newProfileId(),
    provider: DEFAULT_PROVIDER_NAME,
    displayName,
    baseUrl: "",
    apiKey: "",
    anthropicBaseUrl: "",
    chatgptBaseUrl: "",
    defaultModel: "",
  };
}

/** 展示名:留空时继承 provider 名。 */
export function effectiveDisplayName(p: { displayName: string; provider: string }): string {
  return p.displayName.trim() || p.provider.trim();
}

/** ChatGPT 兼容端点有效值:未单独配置时默认与 baseUrl 一致。 */
export function effectiveChatgptBaseUrl(p: { baseUrl: string; chatgptBaseUrl: string }): string {
  return p.chatgptBaseUrl.trim() || p.baseUrl.trim();
}

/** Codex 实际使用的端点来源:显式选择 base 时用 Base URL;否则兼容端点有值就默认用它。 */
export function resolvedCodexBaseUrlSource(p: {
  baseUrl: string;
  chatgptBaseUrl: string;
  codexBaseUrlSource?: CodexBaseUrlSource;
}): CodexBaseUrlSource {
  return p.chatgptBaseUrl.trim() && p.codexBaseUrlSource !== "base" ? "chatgpt" : "base";
}

export const DEFAULT_CONFIG: AppConfig = {
  profiles: [],
  activeProfileId: "",
  provider: DEFAULT_PROVIDER_NAME,
  displayName: "",
  baseUrl: "",
  apiKey: "",
  anthropicBaseUrl: "",
  chatgptBaseUrl: "",
  defaultModel: "",
  codexAccount: "custom",
  knownProviders: [DEFAULT_PROVIDER_NAME],
  excludeDoubao: true,
  codexProxy: { enabled: true, port: 17321 },
  claudeProxy: { enabled: false, port: 17322 },
  debug: { enabled: false, port: 17324 },
  logView: "normal",
};

function cloneProfile(p: GatewayProfile): GatewayProfile {
  return {
    ...p,
    models: p.models?.map((m) => ({ ...m })),
    selectedModels: p.selectedModels ? [...p.selectedModels] : undefined,
    codexListed: p.codexListed ? [...p.codexListed] : undefined,
    codexKnown: p.codexKnown ? [...p.codexKnown] : undefined,
  };
}

/** 深拷贝一份配置(默认配置是模块级单例,避免就地修改污染)。 */
export function cloneConfig(cfg: AppConfig): AppConfig {
  return {
    ...cfg,
    profiles: cfg.profiles.map(cloneProfile),
    models: cfg.models?.map((m) => ({ ...m })),
    selectedModels: cfg.selectedModels ? [...cfg.selectedModels] : undefined,
    codexListed: cfg.codexListed ? [...cfg.codexListed] : undefined,
    codexKnown: cfg.codexKnown ? [...cfg.codexKnown] : undefined,
    knownProviders: [...cfg.knownProviders],
    codexProxy: cfg.codexProxy ? { ...cfg.codexProxy } : undefined,
    claudeProxy: cfg.claudeProxy ? { ...cfg.claudeProxy } : undefined,
    debug: cfg.debug ? { ...cfg.debug } : undefined,
  };
}

/** 记下用过的 provider 名(只增不减:改名后旧名下的产物仍能被认出来并清理)。 */
export function rememberProvider(cfg: AppConfig, name?: string): AppConfig {
  const n = (name ?? cfg.provider).trim();
  if (!n || cfg.knownProviders.includes(n)) return cfg;
  return { ...cfg, knownProviders: [...cfg.knownProviders, n] };
}

export function activeProfile(cfg: AppConfig): GatewayProfile | undefined {
  return cfg.profiles.find((p) => p.id === cfg.activeProfileId) ?? cfg.profiles[0];
}

/** 把某个 profile 的字段投影到顶层(供既有流程读取),不修改传入对象。 */
export function applyProfile(cfg: AppConfig, id: string): AppConfig {
  const p = cfg.profiles.find((x) => x.id === id);
  if (!p) return cfg;
  const next = cloneConfig(cfg);
  next.activeProfileId = p.id;
  next.provider = p.provider;
  next.displayName = p.displayName;
  next.baseUrl = p.baseUrl;
  next.apiKey = p.apiKey;
  next.anthropicBaseUrl = p.anthropicBaseUrl;
  next.chatgptBaseUrl = p.chatgptBaseUrl;
  next.codexBaseUrlSource = p.codexBaseUrlSource;
  next.defaultModel = p.defaultModel;
  next.models = p.models?.map((m) => ({ ...m }));
  next.selectedModels = p.selectedModels ? [...p.selectedModels] : undefined;
  next.codexListed = p.codexListed ? [...p.codexListed] : undefined;
  next.codexKnown = p.codexKnown ? [...p.codexKnown] : undefined;
  return next;
}

/** 把顶层(激活视图)写回对应的 profile,返回完整列表(激活项缺失时补一条)。 */
function syncProfiles(cfg: AppConfig): GatewayProfile[] {
  const list = cfg.profiles.map(cloneProfile);
  const id = cfg.activeProfileId || list[0]?.id || newProfileId();
  const entry: GatewayProfile = {
    id,
    provider: cfg.provider,
    displayName: cfg.displayName,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    anthropicBaseUrl: cfg.anthropicBaseUrl,
    chatgptBaseUrl: cfg.chatgptBaseUrl,
    ...(cfg.codexBaseUrlSource ? { codexBaseUrlSource: cfg.codexBaseUrlSource } : {}),
    defaultModel: cfg.defaultModel,
    models: cfg.models?.map((m) => ({ ...m })),
    ...(cfg.selectedModels ? { selectedModels: [...cfg.selectedModels] } : {}),
    codexListed: cfg.codexListed ? [...cfg.codexListed] : undefined,
    codexKnown: cfg.codexKnown ? [...cfg.codexKnown] : undefined,
  };
  const i = list.findIndex((p) => p.id === id);
  if (i >= 0) list[i] = entry;
  else list.unshift(entry);
  return list;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asStringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const list = v.filter((x): x is string => typeof x === "string" && x.length > 0);
  return list.length > 0 ? list : undefined;
}

/** 勾选列表专用:空数组 [] 有意义(全不选),要与 undefined(未设置=全选)区分开。 */
function asIdList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string" && x.length > 0);
}

function asModelRows(v: unknown): ConfigModelRow[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const rows: ConfigModelRow[] = [];
  for (const m of v) {
    if (!m || typeof m !== "object") continue;
    const row = m as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    rows.push(typeof row.ownedBy === "string" ? { id: row.id, ownedBy: row.ownedBy } : { id: row.id });
  }
  return rows.length > 0 ? rows : undefined;
}

function parseProfile(raw: Record<string, unknown>, fallbackId: string): GatewayProfile {
  const provider = asString(raw.provider) || DEFAULT_PROVIDER_NAME;
  const p: GatewayProfile = {
    id: asString(raw.id) || fallbackId,
    provider,
    displayName: asString(raw.displayName),
    baseUrl: asString(raw.baseUrl),
    apiKey: asString(raw.apiKey),
    anthropicBaseUrl: asString(raw.anthropicBaseUrl),
    chatgptBaseUrl: asString(raw.chatgptBaseUrl),
    defaultModel: asString(raw.defaultModel),
  };
  const src = asString(raw.codexBaseUrlSource);
  if (src === "chatgpt" || src === "base") p.codexBaseUrlSource = src;
  const models = asModelRows(raw.models);
  if (models) p.models = models;
  const selected = asIdList(raw.selectedModels);
  if (selected) p.selectedModels = selected;
  const listed = asStringList(raw.codexListed);
  if (listed) p.codexListed = listed;
  const knownIds = asStringList(raw.codexKnown);
  if (knownIds) p.codexKnown = knownIds;
  return p;
}

/**
 * 读取配置:
 * 1) 有 profiles:逐条保留(本次改动重新引入多连接);
 * 2) 单套配置(旧版):收敛为一条 profile;
 * 3) 空/坏数据:一条空白 profile。
 * 顶层字段始终投影激活项,既有流程无需改动。
 */
export function migrateAppConfig(parsed: unknown): AppConfig {
  const src = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const rawProfiles = Array.isArray(src.profiles)
    ? (src.profiles.filter((p) => p && typeof p === "object") as Array<Record<string, unknown>>)
    : [];
  const profiles: GatewayProfile[] =
    rawProfiles.length > 0
      ? rawProfiles.map((p, i) => parseProfile(p, `p-legacy-${i}`))
      : [parseProfile(src, "p-default")];

  const wanted = asString(src.activeProfileId);
  const active = profiles.find((p) => p.id === wanted) ?? profiles[0];

  const proxy = (src.codexProxy && typeof src.codexProxy === "object" ? src.codexProxy : {}) as Record<string, unknown>;
  const cproxy = (src.claudeProxy && typeof src.claudeProxy === "object" ? src.claudeProxy : {}) as Record<string, unknown>;
  const dbg = (src.debug && typeof src.debug === "object" ? src.debug : {}) as Record<string, unknown>;
  const known = new Set<string>([DEFAULT_PROVIDER_NAME, active.provider]);
  for (const p of profiles) {
    const n = p.provider.trim();
    if (n) known.add(n);
  }
  for (const n of asStringList(src.knownProviders) ?? []) known.add(n);

  const cfg: AppConfig = {
    profiles,
    activeProfileId: active.id,
    provider: active.provider,
    displayName: active.displayName,
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    anthropicBaseUrl: active.anthropicBaseUrl,
    chatgptBaseUrl: active.chatgptBaseUrl,
    defaultModel: active.defaultModel,
    codexAccount: asString(src.codexAccount) === "official" ? "official" : "custom",
    knownProviders: [...known],
    excludeDoubao: typeof src.excludeDoubao === "boolean" ? src.excludeDoubao : true,
    codexProxy: {
      enabled: typeof proxy.enabled === "boolean" ? proxy.enabled : true,
      port: typeof proxy.port === "number" && proxy.port > 0 ? proxy.port : 17321,
    },
    claudeProxy: {
      enabled: typeof cproxy.enabled === "boolean" ? cproxy.enabled : false,
      port: typeof cproxy.port === "number" && cproxy.port > 0 ? cproxy.port : 17322,
    },
    debug: {
      enabled: typeof dbg.enabled === "boolean" ? dbg.enabled : false,
      port: typeof dbg.port === "number" && dbg.port > 0 ? dbg.port : 17324,
    },
    logView: asString(src.logView) === "raw" ? "raw" : "normal",
  };
  if (active.codexBaseUrlSource) cfg.codexBaseUrlSource = active.codexBaseUrlSource;
  if (typeof src.modelsPaneWidth === "number" && Number.isFinite(src.modelsPaneWidth) && src.modelsPaneWidth > 0) {
    cfg.modelsPaneWidth = src.modelsPaneWidth;
  }
  if (typeof src.portalUrl === "string" && src.portalUrl.trim()) {
    cfg.portalUrl = src.portalUrl.trim();
  }
  if (active.models) cfg.models = active.models.map((m) => ({ ...m }));
  if (active.selectedModels) cfg.selectedModels = [...active.selectedModels];
  if (active.codexListed) cfg.codexListed = [...active.codexListed];
  if (active.codexKnown) cfg.codexKnown = [...active.codexKnown];
  return cfg;
}

/** 把顶层激活视图写回 profiles(内存内同步):让内存状态与即将落盘的形状一致,
 *  避免下一次 applyProfile 用陈旧的 profile 副本把顶层新值冲掉。 */
export function syncActiveProfile(cfg: AppConfig): AppConfig {
  const next = cloneConfig(cfg);
  const profiles = syncProfiles(cfg);
  next.profiles = profiles;
  if (!profiles.some((p) => p.id === next.activeProfileId)) next.activeProfileId = profiles[0]?.id ?? "";
  return next;
}

/** 落盘 schema:profiles 为唯一数据源;顶层字段同步写出,兼容旧版本读取。 */
export function serializeAppConfig(cfg: AppConfig): Record<string, unknown> {
  const remembered = rememberProvider(cfg);
  const profiles = syncProfiles(remembered);
  const activeId = profiles.some((p) => p.id === remembered.activeProfileId)
    ? remembered.activeProfileId
    : profiles[0].id;
  const out: Record<string, unknown> = {
    activeProfileId: activeId,
    profiles,
    provider: remembered.provider,
    displayName: remembered.displayName,
    baseUrl: remembered.baseUrl,
    apiKey: remembered.apiKey,
    anthropicBaseUrl: remembered.anthropicBaseUrl,
    chatgptBaseUrl: remembered.chatgptBaseUrl,
    defaultModel: remembered.defaultModel,
    codexAccount: remembered.codexAccount,
    knownProviders: remembered.knownProviders,
    excludeDoubao: remembered.excludeDoubao,
  };
  if (remembered.codexBaseUrlSource) out.codexBaseUrlSource = remembered.codexBaseUrlSource;
  if (remembered.models) out.models = remembered.models;
  if (remembered.selectedModels) out.selectedModels = [...remembered.selectedModels];
  if (remembered.modelsPaneWidth) out.modelsPaneWidth = remembered.modelsPaneWidth;
  if (remembered.portalUrl && remembered.portalUrl.trim()) out.portalUrl = remembered.portalUrl.trim();
  if (remembered.codexListed && remembered.codexListed.length > 0) out.codexListed = remembered.codexListed;
  if (remembered.codexKnown && remembered.codexKnown.length > 0) out.codexKnown = remembered.codexKnown;
  if (remembered.codexProxy) out.codexProxy = { enabled: remembered.codexProxy.enabled, port: remembered.codexProxy.port };
  if (remembered.claudeProxy) out.claudeProxy = { enabled: remembered.claudeProxy.enabled, port: remembered.claudeProxy.port };
  if (remembered.debug) out.debug = { enabled: remembered.debug.enabled, port: remembered.debug.port };
  out.logView = remembered.logView === "raw" ? "raw" : "normal";
  return out;
}

// ---------------------------------------------------------------------------
// 配置去重(同 Base URL + 同 API Key = 同一条连接;名称/显示名不参与比较)
// ---------------------------------------------------------------------------

/** 归一化凭据用 URL:去首尾空白与末尾斜杠;主机名小写(URL host 大小写不敏感),路径保持原样。 */
export function normCredentialUrl(u: string): string {
  const t = u.trim().replace(/\/+$/, "");
  if (!t) return "";
  try {
    const url = new URL(t);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
  } catch {
    return t;
  }
}

/** 去重键:同 baseUrl + 同 apiKey。任一为空时返回空串(空配置不参与去重)。 */
export function credentialKey(p: { baseUrl: string; apiKey: string }): string {
  const base = normCredentialUrl(p.baseUrl);
  const key = p.apiKey.trim();
  return base && key ? `${base}\n${key}` : "";
}

/** 在 profiles 里找与 candidate 同 baseUrl+apiKey 的另一条配置(excludeId 用于排除自己)。 */
export function findDuplicateProfile(
  profiles: GatewayProfile[],
  candidate: { baseUrl: string; apiKey: string; id?: string },
  excludeId?: string,
): GatewayProfile | undefined {
  const key = credentialKey(candidate);
  if (!key) return undefined;
  const skip = excludeId ?? candidate.id;
  return profiles.find((p) => p.id !== skip && credentialKey(p) === key);
}

/** 合并重复配置:以 keep 的 id / provider / 显示名为准,用 from 补全 keep 缺失的端点/模型字段。 */
export function mergeProfileFields(keep: GatewayProfile, from: GatewayProfile): GatewayProfile {
  const pick = (a: string | undefined, b: string | undefined): string => (a?.trim() ? (a as string) : (b ?? ""));
  return {
    ...keep,
    anthropicBaseUrl: pick(keep.anthropicBaseUrl, from.anthropicBaseUrl),
    chatgptBaseUrl: pick(keep.chatgptBaseUrl, from.chatgptBaseUrl),
    defaultModel: pick(keep.defaultModel, from.defaultModel),
    codexBaseUrlSource: keep.codexBaseUrlSource ?? from.codexBaseUrlSource,
    models: keep.models?.length ? keep.models : from.models?.map((m) => ({ ...m })),
    selectedModels: keep.selectedModels ? [...keep.selectedModels] : from.selectedModels ? [...from.selectedModels] : undefined,
    codexListed: keep.codexListed?.length ? keep.codexListed : from.codexListed ? [...from.codexListed] : undefined,
    codexKnown: keep.codexKnown?.length ? keep.codexKnown : from.codexKnown ? [...from.codexKnown] : undefined,
  };
}

/** 为新导入的配置取一个不与其他 profile 冲突的 Provider 名(重名时追加 -2、-3…)。 */
export function uniqueProviderName(profiles: GatewayProfile[], want: string, excludeId?: string): string {
  const base = want.trim() || DEFAULT_PROVIDER_NAME;
  const taken = new Set(
    profiles
      .filter((p) => p.id !== excludeId)
      .map((p) => p.provider.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}-${i}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return base;
}
