// 读取各 Agent 配置里「已写入的模型」(纯文本解析)。
// 左侧模型列表在选中某个 Agent 时用它做聚焦展示;解析失败只返回空数组,由 UI 提示先「配置」。

import { parseJsonc } from "./util";

export type AgentModel = { id: string; note?: string };

/** 合并重复 id(同一模型担任多个 Claude 角色时把角色名合成一条)。 */
function merge(rows: AgentModel[]): AgentModel[] {
  const out: AgentModel[] = [];
  const index = new Map<string, number>();
  for (const r of rows) {
    const id = r.id.trim();
    if (!id) continue;
    const at = index.get(id);
    if (at === undefined) {
      index.set(id, out.length);
      out.push({ id, ...(r.note ? { note: r.note } : {}) });
    } else if (r.note) {
      const notes = out[at].note ? out[at].note!.split("/") : [];
      if (!notes.includes(r.note)) out[at] = { ...out[at], note: [...notes, r.note].join("/") };
    }
  }
  return out;
}

function parseJson(text: string): unknown {
  try {
    return parseJsonc(text) as unknown;
  } catch {
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Claude:~/.claude/settings.json 的角色模型(去 [1m]/[200k] 后缀,标注角色)。 */
export function modelsFromClaudeSettings(text: string): AgentModel[] {
  const env = asRecord(asRecord(parseJson(text))?.env) ?? {};
  const get = (k: string): string => (typeof env[k] === "string" ? String(env[k]) : "");
  const roles: [string, string][] = [
    ["ANTHROPIC_MODEL", "主模型"],
    ["ANTHROPIC_DEFAULT_OPUS_MODEL", "Opus"],
    ["ANTHROPIC_DEFAULT_SONNET_MODEL", "Sonnet"],
    ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "Haiku"],
    ["ANTHROPIC_DEFAULT_FABLE_MODEL", "Fable"],
    ["CLAUDE_CODE_SUBAGENT_MODEL", "子代理"],
  ];
  return merge(roles.map(([key, note]) => ({ id: get(key).replace(/\[[^\]]*\]$/, ""), note })));
}

/** Codex:~/.codex/models.json 中正在生效的目录条目(visibility=hide 的不展示)。 */
export function modelsFromCodexCatalog(text: string): AgentModel[] {
  const doc = asRecord(parseJson(text)) ?? {};
  const list = Array.isArray(doc.models) ? doc.models : [];
  return merge(
    list.map((m) => {
      const e = asRecord(m) ?? {};
      if (e.visibility === "hide") return { id: "" };
      return { id: typeof e.slug === "string" ? e.slug : "" };
    }),
  );
}

/** Pi:~/.pi/agent/models.json 的 providers.<name>.models。 */
export function modelsFromPiModels(text: string, providerName: string): AgentModel[] {
  const doc = asRecord(parseJson(text)) ?? {};
  const p = asRecord(asRecord(doc.providers)?.[providerName]) ?? {};
  const list = Array.isArray(p.models) ? p.models : [];
  return merge(list.map((m) => ({ id: typeof asRecord(m)?.id === "string" ? String(asRecord(m)!.id) : "" })));
}

/** OpenCode:opencode.json 的 provider.<name>.models(以模型 id 为键)。 */
export function modelsFromOpenCodeConfig(text: string, providerName: string): AgentModel[] {
  const doc = asRecord(parseJson(text)) ?? {};
  const models = asRecord(asRecord(asRecord(doc.provider)?.[providerName])?.models) ?? {};
  return merge(Object.keys(models).map((id) => ({ id })));
}

/** WorkBuddy/CodeBuddy:models.json 中 vendor 属于本工具的条目(顶层裸数组或 {models:[]})。 */
export function modelsFromBuddyModels(text: string, vendor: string): AgentModel[] {
  const parsed = parseJson(text);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(asRecord(parsed)?.models) ? (asRecord(parsed)!.models as unknown[]) : [];
  return merge(
    list.map((m) => {
      const e = asRecord(m) ?? {};
      return { id: e.vendor === vendor && typeof e.id === "string" ? e.id : "" };
    }),
  );
}

/** Reasonix:[[providers]] 中 name 匹配的块的 models 数组。 */
export function modelsFromReasonixConfig(text: string, providerName: string): AgentModel[] {
  const blockRe = /^\[\[providers\]\]\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(text)) !== null) {
    const lineEnd = text.indexOf("\n", m.index);
    const bodyStart = lineEnd === -1 ? text.length : lineEnd + 1;
    const rest = text.slice(bodyStart);
    const next = /^\s*\[/m.exec(rest);
    const bodyEnd = next ? bodyStart + next.index : text.length;
    const body = text.slice(bodyStart, bodyEnd);
    const name = body.match(/^name\s*=\s*["']([^"']+)["']\s*$/m)?.[1];
    if (name !== providerName) continue;
    const arr = body.match(/^models\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
    const ids = [...arr.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    return merge(ids.map((id) => ({ id })));
  }
  return [];
}

/** Grok:config.toml 中 [model.<id>] 块且 model_provider 指向本工具的模型。 */
export function modelsFromGrokConfig(text: string, providerName: string): AgentModel[] {
  const out: AgentModel[] = [];
  for (const m of text.matchAll(/^\[model\.([^\]]+)\]\s*$/gm)) {
    if (m.index === undefined) continue;
    const raw = m[1].trim();
    let key = raw;
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try {
        key = JSON.parse(raw) as string;
      } catch {
        continue;
      }
    }
    const lineEnd = text.indexOf("\n", m.index);
    const bodyStart = lineEnd === -1 ? text.length : lineEnd + 1;
    const rest = text.slice(bodyStart);
    const next = /^\s*\[/m.exec(rest);
    const body = text.slice(bodyStart, next ? bodyStart + next.index : text.length);
    if (body.match(/^model_provider\s*=\s*"([^"]+)"/m)?.[1] === providerName) out.push({ id: key });
  }
  return merge(out);
}

type YamlBlock = { bodyStart: number; bodyEnd: number; indent: number };

/** 在 YAML 片段 [from,to) 中按缩进层级找一个 `key:` 块(块体到下一个同级/更浅的键为止)。 */
function findYamlBlock(text: string, key: string, from: number, to: number, minIndent: number): YamlBlock | null {
  const keyRe = new RegExp(`^(\\s*)(?:"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"|${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}):\\s*$`, "gm");
  keyRe.lastIndex = from;
  let m: RegExpExecArray | null;
  while ((m = keyRe.exec(text)) !== null && m.index < to) {
    const indent = m[1].length;
    if (indent < minIndent) continue;
    const lineEnd = text.indexOf("\n", m.index);
    const bodyStart = lineEnd === -1 ? to : Math.min(lineEnd + 1, to);
    let offset = bodyStart;
    let bodyEnd = to;
    for (const line of text.slice(bodyStart, to).split("\n")) {
      const lineIndent = line.match(/^\s*/)?.[0].length ?? 0;
      // YAML 允许「值」是与其键同缩进的序列(models:\n- id: x);这类行仍属于当前块
      const seqAtKeyIndent = lineIndent === indent && /^\s*-(?:\s|$)/.test(line);
      if (line.trim() && lineIndent <= indent && !seqAtKeyIndent) {
        bodyEnd = offset;
        break;
      }
      offset += line.length + 1;
    }
    return { bodyStart, bodyEnd, indent };
  }
  return null;
}

/** dsh:旧版 settings.yaml 或 cordis 版 cordis.patch.yml 里的模型列表。 */
export function modelsFromDshConfig(text: string, providerName: string): AgentModel[] {
  const legacy = modelsFromYamlProvider(text, ["llm-pi-ai", "providers", providerName]);
  if (legacy.length > 0) return legacy;
  const item = /^([ \t]*)-[ \t]*id:[ \t]*["']?llm-pi-ai["']?[ \t]*$/m.exec(text);
  if (!item || item.index === undefined) return [];
  const itemIndent = item[1].length;
  const itemStart = Math.min(text.length, text.indexOf("\n", item.index) + 1 || text.length);
  let itemEnd = text.length;
  let offset = itemStart;
  for (const line of text.slice(itemStart).split("\n")) {
    if (line.trim() && (line.match(/^\s*/)?.[0].length ?? 0) <= itemIndent) {
      itemEnd = offset;
      break;
    }
    offset += line.length + 1;
  }
  const config = findYamlBlock(text, "config", itemStart, itemEnd, itemIndent + 1);
  if (!config) return [];
  const prov = findYamlBlock(text, "providers", config.bodyStart, config.bodyEnd, config.indent + 1);
  if (!prov) return [];
  const p = findYamlBlock(text, providerName, prov.bodyStart, prov.bodyEnd, prov.indent + 1);
  if (!p) return [];
  const models = findYamlBlock(text, "models", p.bodyStart, p.bodyEnd, p.indent + 1);
  if (!models) return [];
  return merge(
    [...text.slice(models.bodyStart, models.bodyEnd).matchAll(/^\s*-\s*id:\s*("?)([^"\n]+?)\1\s*$/gm)].map((x) => ({ id: x[2].trim() })),
  );
}

/** 按 YAML 路径(如 ["llm-pi-ai","providers",name])取 models 子块中的模型 id。
 *  dsh/omp 写 `- id: x` 列表;Hermes 以模型 id 为键。 */
export function modelsFromYamlProvider(text: string, path: string[]): AgentModel[] {
  let from = 0;
  let to = text.length;
  let minIndent = 0;
  for (const key of path) {
    const block = findYamlBlock(text, key, from, to, minIndent);
    if (!block) return [];
    from = block.bodyStart;
    to = block.bodyEnd;
    minIndent = block.indent + 1;
  }
  const models = findYamlBlock(text, "models", from, to, minIndent);
  if (!models) return [];
  const body = text.slice(models.bodyStart, models.bodyEnd);
  const listed = [...body.matchAll(/^\s*-\s*id:\s*("?)([^"\n]+?)\1\s*$/gm)].map((x) => ({ id: x[2].trim() }));
  if (listed.length > 0) return merge(listed);

  // Hermes:models 下每个模型是 id 作键的块,取「第一个子层缩进」上的键
  const firstIndent = body.split("\n").find((l) => l.trim())?.match(/^\s*/)?.[0].length ?? -1;
  if (firstIndent < 0) return [];
  return merge(
    [...body.matchAll(/^(\s*)(?:"([^"]+)"|([^:\s][^:]*)):\s*$/gm)]
      .filter((x) => x[1].length === firstIndent)
      .map((x) => ({ id: (x[2] ?? x[3] ?? "").trim() })),
  );
}
