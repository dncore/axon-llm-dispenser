// 从已安装 Agent 的配置(provider-inventory 的清单)推导「连接配置(profile)」候选。
//
// 端点反推:
//   - Claude Code 的 ANTHROPIC_BASE_URL 是 Anthropic 端点(…/api/anthropic)→ 反推 Base URL(…/api/v1);
//   - Codex 的 [model_providers.<name>.base_url] 是 Codex 直接访问的端点 → 当作 Base URL,
//     同时记为 ChatGPT 兼容端点,并反推 Anthropic 端点;
//   - 其它 Agent 的 provider baseUrl 视为 OpenAI 兼容 Base URL → 反推 Anthropic 端点。
// 去重:同 Base URL + 同 API Key 的条目合并为一条候选(跨 Agent;provider 名/显示名不同不算不同)。
// 纯函数,无 I/O;文件读取在 flows.agentInventories。

import { deriveAnthropicUrl } from "./claude";
import { DEFAULT_PROVIDER_NAME, findDuplicateProfile, newProfileId, normCredentialUrl, type GatewayProfile } from "./appconfig";

export type ImportInventoryEntry = {
  name: string;
  baseUrl: string | null;
  apiKey: string | null;
  active: boolean;
};

export type ImportInventory = {
  tool: string;
  label: string;
  entries: ImportInventoryEntry[];
};

export type ImportSource = { tool: string; label: string; name: string };

export type ImportCandidate = {
  baseUrl: string;
  apiKey: string;
  anthropicBaseUrl: string;
  chatgptBaseUrl: string;
  provider: string;
  active: boolean;
  sources: ImportSource[];
};

/** 归一化端点 URL:去空白与末尾斜杠,主机名小写(与配置去重的 URL 归一化保持一致)。 */
export function normEndpoint(u: string): string {
  return normCredentialUrl(u);
}

/** 反向推导(Anthropic 端点 → Base URL):…/api/anthropic → …/api/v1;…/anthropic → …/v1;其它原样返回。 */
export function deriveBaseUrlFromAnthropic(anthropicUrl: string): string {
  const t = normEndpoint(anthropicUrl);
  if (t.endsWith("/api/anthropic")) return `${t.slice(0, -"/api/anthropic".length)}/api/v1`;
  if (t.endsWith("/anthropic")) return `${t.slice(0, -"/anthropic".length)}/v1`;
  return t;
}

export type EndpointKind = "anthropic" | "openai" | "codex";

/** 按一个已知端点反推整套端点(anthropic → 反推 Base URL;openai/codex → 反推 Anthropic 端点)。 */
export function inferEndpoints(input: { url: string; kind: EndpointKind }): {
  baseUrl: string;
  anthropicBaseUrl: string;
  chatgptBaseUrl: string;
} {
  const u = normEndpoint(input.url);
  if (!u) return { baseUrl: "", anthropicBaseUrl: "", chatgptBaseUrl: "" };
  if (input.kind === "anthropic") {
    return { baseUrl: deriveBaseUrlFromAnthropic(u), anthropicBaseUrl: u, chatgptBaseUrl: "" };
  }
  // Codex 的 base_url 是 Codex 直接能访问的端点 → 同时记作 ChatGPT 兼容端点;
  // 其它 Agent 的 baseUrl 视为普通 OpenAI 兼容 Base URL(chatgpt 端点留空 = 默认与 Base URL 一致)。
  return {
    baseUrl: u,
    anthropicBaseUrl: deriveAnthropicUrl(u),
    chatgptBaseUrl: input.kind === "codex" ? u : "",
  };
}

function validProviderName(raw: string): string {
  const t = raw.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(t) ? t : "";
}

type Finding = {
  tool: string;
  label: string;
  name: string;
  apiKey: string;
  url: string;
  kind: EndpointKind;
  active: boolean;
};

export type CollectOptions = {
  /** 跳过某些 URL(如 Axon 自己写的本机转换代理地址 localhost:17321/17322)。 */
  skipUrl?: (url: string) => boolean;
};

/**
 * 汇总各 Agent 配置里的 custom provider → 候选连接配置。
 * 规则:同 Base URL + 同 API Key 合并;Anthropic 端点反推的 Base URL 若与某条显式 Base 同源且
 * 互补(…/api/v1 ↔ …/v1),也合并到显式 Base 那条(以实际在用的显式地址为准)。
 */
export function collectImportCandidates(inventories: ImportInventory[], opts: CollectOptions = {}): ImportCandidate[] {
  const findings: Finding[] = [];
  for (const inv of inventories) {
    for (const e of inv.entries) {
      const url = normEndpoint(e.baseUrl ?? "");
      const apiKey = (e.apiKey ?? "").trim();
      if (!url || !apiKey) continue;
      if (opts.skipUrl?.(url)) continue;
      // Claude Code 只有一组 env(条目名固定 "env",不是 provider 名)
      const name = inv.tool === "claude" ? "" : e.name;
      const kind: EndpointKind = inv.tool === "claude" ? "anthropic" : inv.tool === "codex" ? "codex" : "openai";
      findings.push({ tool: inv.tool, label: inv.label, name, apiKey, url, kind, active: e.active });
    }
  }
  // 先处理显式 Base(openai/codex),再处理 anthropic 端点(便于合并到同源的显式 Base)
  findings.sort((a, b) => Number(a.kind === "anthropic") - Number(b.kind === "anthropic"));

  const candidates: ImportCandidate[] = [];
  const providerLocked = new Set<ImportCandidate>();
  const addSource = (c: ImportCandidate, f: Finding): void => {
    if (!c.sources.some((s) => s.tool === f.tool && s.name === f.name)) {
      c.sources.push({ tool: f.tool, label: f.label, name: f.name });
    }
  };
  const applyProvider = (c: ImportCandidate, f: Finding): void => {
    const name = validProviderName(f.name);
    if (!name) return;
    if (f.active) {
      c.provider = name;
      providerLocked.add(c);
    } else if (!c.provider && !providerLocked.has(c)) {
      c.provider = name;
    }
  };

  for (const f of findings) {
    const ep = inferEndpoints({ url: f.url, kind: f.kind });
    if (!ep.baseUrl) continue;
    let target = candidates.find((c) => c.baseUrl === ep.baseUrl && c.apiKey === f.apiKey);
    if (!target && f.kind === "anthropic") {
      // 从 Anthropic 端点反推的 base 可能是 …/api/v1 也可能是 …/v1(deriveAnthropicUrl 两者都映射到
      // …/api/anthropic)。用「同 Key + 该 base 推出来的 Anthropic 端点就是这个端点」找同一条候选。
      const anthropic = normEndpoint(ep.anthropicBaseUrl);
      target = candidates.find(
        (c) => c.apiKey === f.apiKey && normEndpoint(deriveAnthropicUrl(c.baseUrl)) === anthropic,
      );
    }
    if (!target) {
      target = {
        baseUrl: ep.baseUrl,
        apiKey: f.apiKey,
        anthropicBaseUrl: ep.anthropicBaseUrl,
        chatgptBaseUrl: ep.chatgptBaseUrl,
        provider: "",
        active: false,
        sources: [],
      };
      candidates.push(target);
    }
    // 合并:显式 Anthropic 端点优先(来自 Claude);chatgpt 端点只在 codex 来源补;
    if (f.kind === "anthropic") target.anthropicBaseUrl = ep.anthropicBaseUrl;
    else if (!target.anthropicBaseUrl) target.anthropicBaseUrl = ep.anthropicBaseUrl;
    if (f.kind === "codex" && ep.chatgptBaseUrl) target.chatgptBaseUrl = ep.chatgptBaseUrl;
    if (f.active) target.active = true;
    applyProvider(target, f);
    addSource(target, f);
  }

  for (const c of candidates) {
    if (!c.provider) c.provider = DEFAULT_PROVIDER_NAME;
  }
  return candidates;
}

/** 找到候选对应的已有配置:先按 baseUrl + apiKey 精确查;
 *  再看同 apiKey 的已有配置能否推出同一个 Anthropic 端点(Claude Code 只给 anthropic 端点,反推的 base
 *  可能是 …/api/v1 而原配置写的是 …/v1 —— 同网关的两种写法)。 */
export function findDuplicateProfileForCandidate(profiles: GatewayProfile[], c: ImportCandidate): GatewayProfile | undefined {
  const exact = findDuplicateProfile(profiles, c);
  if (exact) return exact;
  const anthropic = normEndpoint(c.anthropicBaseUrl);
  if (!anthropic || c.anthropicBaseUrl.trim() === "" || c.sources.every((s) => s.tool !== "claude")) return undefined;
  return profiles.find(
    (p) =>
      p.apiKey.trim() === c.apiKey.trim() &&
      p.baseUrl.trim() !== "" &&
      normEndpoint(deriveAnthropicUrl(p.baseUrl)) === anthropic,
  );
}

/** 把候选转成一条新的连接配置(provider 重名时由调用方先 uniqueProviderName 改好)。 */
export function candidateToProfile(c: ImportCandidate): GatewayProfile {
  return {
    id: newProfileId(),
    provider: c.provider || DEFAULT_PROVIDER_NAME,
    displayName: "",
    baseUrl: c.baseUrl,
    apiKey: c.apiKey,
    anthropicBaseUrl: c.anthropicBaseUrl,
    chatgptBaseUrl: c.chatgptBaseUrl,
    defaultModel: "",
  };
}

/** 把候选的端点信息补进已有 profile(只在原字段为空时填,不覆盖已有配置)。 */
export function mergeCandidateIntoProfile(p: GatewayProfile, c: ImportCandidate): GatewayProfile {
  return {
    ...p,
    anthropicBaseUrl: p.anthropicBaseUrl.trim() ? p.anthropicBaseUrl : c.anthropicBaseUrl,
    chatgptBaseUrl: p.chatgptBaseUrl.trim() ? p.chatgptBaseUrl : c.chatgptBaseUrl,
  };
}
