// Provider inventory:枚举各 agent 配置文件里本 app 写过/用户创建的 provider,
// 标注 active、本 app 名称、同凭据重复项,并提供按名清理的纯文本变换。
//
// 这里只做“文本进 → 结果出”,文件 IO 在 flows.ts。所有删除都只接受
// “同 baseUrl + 同 apiKey、非 active、非本 app 名称、未被模型引用”的条目,
// 由调用方再次校验,避免误删用户自己的 provider。

import {
  extractClaudeProvider,
  extractCodexProvider,
  extractDshProvider,
  extractGrokProvider,
  extractOmpProvider,
  extractOpenCodeProvider,
  extractPiProvider,
  extractReasonixProvider,
  type FoundProvider,
} from "./agent-config";
import { parseBuddyFile, serializeBuddyFile, stripChatCompletions } from "./buddy";
import { removeModelProviderSections } from "./codex";
import { listDshProviderBlocks, removeDshProviderBlocks } from "./dsh";
import { grokProviderRefs, removeGrokProviderSections } from "./grok";
import { extractHermesProvider, listHermesProviderBlocks, removeHermesProviderBlocks } from "./hermes";
import { listOmpProviderBlocks, removeOmpProviderBlocks } from "./omp";
import { listReasonixProviderBlocks, removeReasonixProviderBlocks } from "./reasonix";
import { blockBodyEnd, findKeyInRegion, headerHasInlineContent, lineAfter } from "./util";

export type ProviderEntry = {
  name: string;
  baseUrl: string | null;
  apiKey: string | null;
  active: boolean;
  appName: boolean;
  modelCount: number | null;
  /** Grok:该 provider 被多少个 [model.<id>] 块引用;其它工具为 null。 */
  refs: number | null;
  /** baseUrl + apiKey 是否与当前网关完全一致(Key 必须读得到)。 */
  matchesCurrent: boolean;
  removable: boolean;
  /** 不可删除的原因(给 UI 展示);可删除时为 undefined。 */
  reason?: string;
};

export type AgentInventory = {
  tool: string;
  label: string;
  configPaths: string[];
  expectedBaseUrl: string | null;
  activeName: string | null;
  entries: ProviderEntry[];
  /** 与当前网关同凭据的条目数(含 active / 本 app 名称)。>1 即存在重复。 */
  duplicateCount: number;
  cleanupSupported: boolean;
  note?: string;
};

export type InventoryOptions = {
  providerName: string;
  /** Buddy 的 vendor 是 displayName || provider;其它工具等于 providerName。 */
  appName?: string;
  wantBaseUrl: string;
  wantApiKey: string;
};

export type InventoryTexts = Record<string, string>;

export const INVENTORY_TOOLS = [
  "claude",
  "codex",
  "reasonix",
  "dsh",
  "pi",
  "omp",
  "opencode",
  "grok",
  "workbuddy",
  "codebuddy",
  "hermes",
] as const;

export type InventoryTool = (typeof INVENTORY_TOOLS)[number];

export const INVENTORY_LABELS: Record<InventoryTool, string> = {
  claude: "Claude Code",
  codex: "Codex",
  reasonix: "Reasonix",
  dsh: "DeepSeek Harness (dsh)",
  pi: "Pi agent",
  omp: "Oh My Pi",
  opencode: "OpenCode",
  grok: "Grok",
  workbuddy: "WorkBuddy",
  codebuddy: "CodeBuddy",
  hermes: "Hermes",
};

/** 去掉末尾斜杠后比较 URL。 */
export function normBaseUrl(u: string | null | undefined): string | null {
  if (typeof u !== "string") return null;
  const t = u.trim().replace(/\/+$/, "");
  return t.length > 0 ? t : null;
}

/** 同凭据:baseUrl 归一化后相等,且 Key 读得到并完全一致。 */
export function sameGatewayCredentials(
  entry: { baseUrl: string | null; apiKey: string | null },
  wantBaseUrl: string,
  wantApiKey: string,
): boolean {
  const a = normBaseUrl(entry.baseUrl);
  const b = normBaseUrl(wantBaseUrl);
  return a !== null && b !== null && a === b && wantApiKey.length > 0 && entry.apiKey !== null && entry.apiKey === wantApiKey;
}

function rawEntry(
  name: string,
  found: FoundProvider,
  opts: { active: boolean; modelCount?: number | null; refs?: number | null },
): Omit<ProviderEntry, "appName" | "matchesCurrent" | "removable" | "reason"> {
  return {
    name,
    baseUrl: found.baseUrl,
    apiKey: found.apiKey,
    active: opts.active,
    modelCount: opts.modelCount ?? null,
    refs: opts.refs ?? null,
  };
}

function finalize(
  raw: Omit<ProviderEntry, "appName" | "matchesCurrent" | "removable" | "reason">[],
  opts: InventoryOptions,
  cleanupSupported: boolean,
): { entries: ProviderEntry[]; duplicateCount: number } {
  const appName = opts.appName ?? opts.providerName;
  let duplicateCount = 0;
  const entries = raw.map((e) => {
    const matchesCurrent = sameGatewayCredentials(e, opts.wantBaseUrl, opts.wantApiKey);
    if (matchesCurrent) duplicateCount++;
    const reasons: string[] = [];
    if (!cleanupSupported) reasons.push("该工具不支持自动清理");
    if (e.active) reasons.push("当前正在使用");
    if (e.name === appName) reasons.push("本 app 当前名称");
    if (!matchesCurrent) {
      reasons.push(e.baseUrl === null ? "未读到 baseUrl" : "baseUrl/Key 与当前网关不一致");
    }
    if (e.refs !== null && e.refs > 0) reasons.push(`被 ${e.refs} 个模型引用`);
    return {
      ...e,
      appName: e.name === appName,
      matchesCurrent,
      removable: reasons.length === 0,
      reason: reasons.length > 0 ? reasons.join("；") : undefined,
    };
  });
  return { entries, duplicateCount };
}

function safeExtract(fn: () => FoundProvider): FoundProvider {
  try {
    return fn();
  } catch {
    return { baseUrl: null, apiKey: null };
  }
}

// ---------------------------------------------------------------------------
// TOML 类(Codex / Grok)
// ---------------------------------------------------------------------------

function tomlSectionNames(text: string, prefix: string): string[] {
  const re = new RegExp(`^\\[${prefix}\\.([A-Za-z0-9._-]+)\\]\\s*$`, "gm");
  return [...text.matchAll(re)].map((m) => m[1]);
}

function codexInventory(text: string, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const activeName = text.match(/^model_provider\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  const raw = tomlSectionNames(text, "model_providers").map((name) =>
    rawEntry(name, safeExtract(() => extractCodexProvider(text, name)), { active: name === activeName }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return { expectedBaseUrl: opts.wantBaseUrl || null, activeName, entries, duplicateCount, cleanupSupported: true };
}

function grokInventory(text: string, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const refs = grokProviderRefs(text);
  const raw = tomlSectionNames(text, "model_providers").map((name) =>
    rawEntry(name, safeExtract(() => extractGrokProvider(text, name)), {
      active: false,
      refs: refs.get(name) ?? 0,
      modelCount: refs.get(name) ?? 0,
    }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return {
    expectedBaseUrl: opts.wantBaseUrl || null,
    activeName: null,
    entries,
    duplicateCount,
    cleanupSupported: true,
    note: "Grok 的 [model.*] 块各自绑定 provider；被引用的 provider 不可删除",
  };
}

// ---------------------------------------------------------------------------
// JSON 类(Pi / OpenCode / Buddy)
// ---------------------------------------------------------------------------

function piInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  let doc: { providers?: Record<string, { baseUrl?: string; models?: unknown[] }> } = {};
  let settings: { defaultProvider?: string } = {};
  try {
    doc = texts.models ? (JSON.parse(texts.models) as typeof doc) : {};
  } catch {
    // 非法 JSON:没有可枚举项
  }
  try {
    settings = texts.settings ? (JSON.parse(texts.settings) as typeof settings) : {};
  } catch {
    // ignore
  }
  const activeName = typeof settings.defaultProvider === "string" ? settings.defaultProvider : null;
  const raw = Object.keys(doc.providers ?? {}).map((name) => {
    const p = doc.providers?.[name];
    return rawEntry(name, safeExtract(() => extractPiProvider(texts.models ?? "", name)), {
      active: name === activeName,
      modelCount: Array.isArray(p?.models) ? p.models.length : null,
    });
  });
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return { expectedBaseUrl: opts.wantBaseUrl || null, activeName, entries, duplicateCount, cleanupSupported: true };
}

function opencodeInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  let doc: { provider?: Record<string, { models?: Record<string, unknown> }>; model?: string } = {};
  try {
    doc = texts.config ? (JSON.parse(texts.config) as typeof doc) : {};
  } catch {
    // ignore
  }
  const activeName = typeof doc.model === "string" && doc.model.includes("/") ? doc.model.split("/")[0] : null;
  const raw = Object.keys(doc.provider ?? {}).map((name) =>
    rawEntry(name, safeExtract(() => extractOpenCodeProvider(texts.config ?? "", texts.auth ?? "", name)), {
      active: name === activeName,
      modelCount: Object.keys(doc.provider?.[name]?.models ?? {}).length,
    }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return {
    expectedBaseUrl: opts.wantBaseUrl || null,
    activeName,
    entries,
    duplicateCount,
    cleanupSupported: true,
    note: "清理只删 opencode.json 的 provider 段，auth.json 里的旧 key 保留",
  };
}

function buddyInventory(
  tool: "workbuddy" | "codebuddy",
  text: string,
  opts: InventoryOptions,
): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const file = (() => {
    try {
      return parseBuddyFile(text, tool, "models.json");
    } catch {
      return null;
    }
  })();
  if (!file) {
    return { expectedBaseUrl: opts.wantBaseUrl || null, activeName: null, entries: [], duplicateCount: 0, cleanupSupported: false, note: "models.json 解析失败" };
  }
  const groups = new Map<string, typeof file.entries>();
  for (const e of file.entries) {
    if (!e.vendor) continue;
    const list = groups.get(e.vendor) ?? [];
    list.push(e);
    groups.set(e.vendor, list);
  }
  const raw = [...groups.entries()].map(([name, entries]) => {
    const urls = new Set(entries.map((e) => stripChatCompletions(e.url)));
    const keys = new Set(entries.map((e) => (typeof e.apiKey === "string" && e.apiKey ? e.apiKey : null)));
    return rawEntry(
      name,
      {
        baseUrl: urls.size === 1 ? ([...urls][0] ?? null) : null,
        apiKey: keys.size === 1 ? ([...keys][0] ?? null) : null,
      },
      { active: false, modelCount: entries.length },
    );
  });
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return {
    expectedBaseUrl: opts.wantBaseUrl || null,
    activeName: null,
    entries,
    duplicateCount,
    cleanupSupported: true,
    note: "同一 vendor 的条目会整组删除；auth/其它 vendor 不动",
  };
}

// ---------------------------------------------------------------------------
// YAML 类(Reasonix / dsh / omp / Hermes)
// ---------------------------------------------------------------------------

function reasonixInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const activeName = texts.config?.match(/^default_model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  const names = new Set(listReasonixProviderBlocks(texts.config ?? "").map((b) => b.name));
  const raw = [...names].map((name) =>
    rawEntry(name, safeExtract(() => extractReasonixProvider(texts.config ?? "", texts.env ?? "", name)), {
      active: name === activeName,
    }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return { expectedBaseUrl: opts.wantBaseUrl || null, activeName, entries, duplicateCount, cleanupSupported: true };
}

function dshInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const settings = texts.settings ?? "";
  let activeName: string | null = null;
  const dm = findKeyInRegion(settings, 0, settings.length, "agent-default-model", 0);
  if (dm) {
    const bodyStart = lineAfter(settings, dm.end);
    const body = settings.slice(bodyStart, blockBodyEnd(settings, bodyStart, dm.indent, settings.length));
    activeName = body.match(/^ *provider: *(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? null;
  }
  const names = listDshProviderBlocks(settings).map((b) => b.name);
  const raw = names.map((name) =>
    rawEntry(name, safeExtract(() => extractDshProvider(settings, texts.credentials ?? "", name)), {
      active: name === activeName,
    }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return {
    expectedBaseUrl: opts.wantBaseUrl || null,
    activeName,
    entries,
    duplicateCount,
    cleanupSupported: true,
    note: "只删 settings.yaml 的 provider 路由，.credentials.yaml 里的凭据保留",
  };
}

function ompInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const models = texts.models ?? "";
  const names = listOmpProviderBlocks(models).map((b) => b.name);
  const raw = names.map((name) =>
    rawEntry(name, safeExtract(() => extractOmpProvider(models, name)), { active: false }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return {
    expectedBaseUrl: opts.wantBaseUrl || null,
    activeName: null,
    entries,
    duplicateCount,
    cleanupSupported: true,
    note: "omp 没有单一生效的 provider；删除 provider 会一并移除其模型条目",
  };
}

function hermesInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const text = texts.config ?? "";
  let activeName: string | null = null;
  const model = findKeyInRegion(text, 0, text.length, "model", 0);
  if (model) {
    const bodyStart = lineAfter(text, model.end);
    const body = text.slice(bodyStart, blockBodyEnd(text, bodyStart, model.indent, text.length));
    activeName = body.match(/^ *provider: *(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? null;
  }
  const names = listHermesProviderBlocks(text).map((b) => b.name);
  const raw = names.map((name) =>
    rawEntry(name, safeExtract(() => extractHermesProvider(text, name)), { active: name === activeName }),
  );
  const { entries, duplicateCount } = finalize(raw, opts, true);
  return { expectedBaseUrl: opts.wantBaseUrl || null, activeName, entries, duplicateCount, cleanupSupported: true };
}

function claudeInventory(texts: InventoryTexts, opts: InventoryOptions): Omit<AgentInventory, "tool" | "label" | "configPaths"> {
  const found = safeExtract(() => extractClaudeProvider(texts.settings ?? ""));
  const raw = [rawEntry("env", found, { active: true })];
  const { entries, duplicateCount } = finalize(raw, opts, false);
  return {
    expectedBaseUrl: opts.wantBaseUrl || null,
    activeName: "env",
    entries,
    duplicateCount,
    cleanupSupported: false,
    note: "Claude 只有一组 env，没有 provider 名可管理",
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function inventoryFor(
  tool: string,
  texts: InventoryTexts,
  opts: InventoryOptions,
): AgentInventory {
  const base = (() => {
    switch (tool) {
      case "codex":
        return codexInventory(texts.config ?? "", opts);
      case "grok":
        return grokInventory(texts.config ?? "", opts);
      case "reasonix":
        return reasonixInventory(texts, opts);
      case "dsh":
        return dshInventory(texts, opts);
      case "pi":
        return piInventory(texts, opts);
      case "omp":
        return ompInventory(texts, opts);
      case "opencode":
        return opencodeInventory(texts, opts);
      case "hermes":
        return hermesInventory(texts, opts);
      case "workbuddy":
      case "codebuddy":
        return buddyInventory(tool, texts.models ?? "", opts);
      case "claude":
        return claudeInventory(texts, opts);
      default:
        return {
          expectedBaseUrl: opts.wantBaseUrl || null,
          activeName: null,
          entries: [],
          duplicateCount: 0,
          cleanupSupported: false,
          note: "该工具不支持 provider 枚举",
        };
    }
  })();
  return {
    tool,
    label: INVENTORY_LABELS[tool as InventoryTool] ?? tool,
    configPaths: [],
    ...base,
  };
}

/** 顶层 TOML 键 upsert(只用于 model_provider / default_model 这类简单标量)。 */
function upsertTomlTopLevel(text: string, key: string, value: string): string {
  const line = `${key} = ${JSON.stringify(value)}`;
  const re = new RegExp(`^${key}\\s*=.*$`, "m");
  return re.test(text) ? text.replace(re, line) : line + "\n" + text;
}

function yamlScalar(value: string): string {
  return /^[A-Za-z0-9._-]+$/.test(value) ? value : JSON.stringify(value);
}

/** 在 `section:` 的子块里 upsert 一个标量键;section 不存在则抛错(避免凭空造配置)。 */
function upsertYamlSectionScalar(text: string, section: string, key: string, value: string): string {
  const sec = findKeyInRegion(text, 0, text.length, section, 0);
  if (!sec) throw new Error(`配置里没有 ${section}: 段，请先在该 agent 里完成一次配置`);
  if (headerHasInlineContent(text, sec.start, sec.end)) {
    throw new Error(`${section}: 使用了内联写法，请先手动改成块写法再切换 provider`);
  }
  const bodyStart = lineAfter(text, sec.end);
  const bodyEnd = blockBodyEnd(text, bodyStart, sec.indent, text.length);
  const body = text.slice(bodyStart, bodyEnd);
  const re = new RegExp(`^( *)${key}:.*$`, "m");
  const m = re.exec(body);
  if (m) {
    const lineStart = bodyStart + m.index;
    const lineEnd = text.indexOf("\n", lineStart);
    const lineEndSafe = lineEnd === -1 ? text.length : lineEnd;
    return text.slice(0, lineStart) + `${m[1]}${key}: ${yamlScalar(value)}` + text.slice(lineEndSafe);
  }
  const indent = body.match(/^( *)\S/m)?.[1]?.length ?? sec.indent + 2;
  return text.slice(0, bodyStart) + " ".repeat(indent) + `${key}: ${yamlScalar(value)}\n` + text.slice(bodyStart);
}

/** 把某个已存在的 provider 设为该 agent 的当前 provider(只改选择器,不改模型列表)。 */
export function setActiveProviderInTexts(
  tool: string,
  texts: InventoryTexts,
  name: string,
): { texts: InventoryTexts; changed: boolean } {
  switch (tool) {
    case "codex": {
      const before = texts.config ?? "";
      const after = upsertTomlTopLevel(before, "model_provider", name);
      return { texts: { config: after }, changed: after !== before };
    }
    case "reasonix": {
      const before = texts.config ?? "";
      const after = upsertTomlTopLevel(before, "default_model", name);
      return { texts: { config: after }, changed: after !== before };
    }
    case "pi": {
      const before = texts.settings ?? "";
      const doc = before ? (JSON.parse(before) as Record<string, unknown>) : {};
      doc.defaultProvider = name;
      const after = JSON.stringify(doc, null, 2) + "\n";
      return { texts: { settings: after }, changed: after !== before };
    }
    case "opencode": {
      const before = texts.config ?? "";
      const doc = before ? (JSON.parse(before) as { model?: string }) : {};
      if (typeof doc.model !== "string" || !doc.model.includes("/")) {
        throw new Error("OpenCode 当前没有 provider/model 形式的默认模型，请先在客户端里选一个模型");
      }
      const modelId = doc.model.split("/").slice(1).join("/");
      doc.model = `${name}/${modelId}`;
      const after = JSON.stringify(doc, null, 2) + "\n";
      return { texts: { config: after }, changed: after !== before };
    }
    case "dsh": {
      const before = texts.settings ?? "";
      const dm = findKeyInRegion(before, 0, before.length, "agent-default-model", 0);
      if (!dm) throw new Error("dsh 配置里没有 agent-default-model: 段");
      const bodyStart = lineAfter(before, dm.end);
      const body = before.slice(bodyStart, blockBodyEnd(before, bodyStart, dm.indent, before.length));
      if (!/^ *model: */m.test(body)) {
        throw new Error("dsh 还没选默认模型，请先在 dsh 里选一个模型再切换 provider");
      }
      const after = upsertYamlSectionScalar(before, "agent-default-model", "provider", name);
      return { texts: { settings: after }, changed: after !== before };
    }
    case "hermes": {
      const before = texts.config ?? "";
      const after = upsertYamlSectionScalar(before, "model", "provider", name);
      return { texts: { config: after }, changed: after !== before };
    }
    default:
      throw new Error(`${tool}: 该工具没有可安全切换的 active provider 选择器`);
  }
}

/** 删除点名的 provider。只应在 flows 层校验 removable 之后调用。 */
export function removeProviders(
  tool: string,
  texts: InventoryTexts,
  names: Iterable<string>,
): { texts: InventoryTexts; removed: string[] } {
  const list = [...names];
  switch (tool) {
    case "codex": {
      const r = removeModelProviderSections(texts.config ?? "", list);
      return { texts: { config: r.text }, removed: r.removed };
    }
    case "grok": {
      const r = removeGrokProviderSections(texts.config ?? "", list);
      return { texts: { config: r.text }, removed: r.removed };
    }
    case "reasonix": {
      const r = removeReasonixProviderBlocks(texts.config ?? "", list);
      return { texts: { config: r.text }, removed: r.removed };
    }
    case "dsh": {
      const r = removeDshProviderBlocks(texts.settings ?? "", list);
      return { texts: { settings: r.text }, removed: r.removed };
    }
    case "omp": {
      const r = removeOmpProviderBlocks(texts.models ?? "", list);
      return { texts: { models: r.text }, removed: r.removed };
    }
    case "hermes": {
      const r = removeHermesProviderBlocks(texts.config ?? "", list);
      return { texts: { config: r.text }, removed: r.removed };
    }
    case "pi": {
      const doc = texts.models ? (JSON.parse(texts.models) as { providers?: Record<string, unknown> }) : {};
      const providers = doc.providers ?? {};
      const removed = list.filter((n) => {
        if (!(n in providers)) return false;
        delete providers[n];
        return true;
      });
      doc.providers = providers;
      return { texts: { models: JSON.stringify(doc, null, 2) + "\n" }, removed };
    }
    case "opencode": {
      const doc = texts.config ? (JSON.parse(texts.config) as { provider?: Record<string, unknown> }) : {};
      const providers = doc.provider ?? {};
      const removed = list.filter((n) => {
        if (!(n in providers)) return false;
        delete providers[n];
        return true;
      });
      doc.provider = providers;
      return { texts: { config: JSON.stringify(doc, null, 2) + "\n" }, removed };
    }
    case "workbuddy":
    case "codebuddy": {
      const file = parseBuddyFile(texts.models ?? "", tool, "models.json");
      const removed = [...new Set(file.entries.filter((e) => list.includes(e.vendor)).map((e) => e.vendor))];
      file.entries = file.entries.filter((e) => !list.includes(e.vendor));
      return { texts: { models: serializeBuddyFile(file) }, removed };
    }
    default:
      throw new Error(`${tool}: 不支持删除 provider`);
  }
}
