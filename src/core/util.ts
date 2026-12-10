// 通用工具:纯函数,不依赖 Node/DOM。

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 容忍注释与尾逗号的 JSON 解析(JSONC)。Claude Code / OpenCode 等会在 settings.json、
 * opencode.json 里写注释或尾逗号,严格 JSON.parse 会直接失败。
 */
export function parseJsonc<T = unknown>(text: string): T {
  // Windows 编辑器/PowerShell 会写出 UTF-8 BOM,JSON.parse 遇到 BOM 直接抛错
  // (WorkBuddy 的 mcp.json 就是这样整份失效的),这里统一剥掉。
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // 字符串原样复制(处理转义,避免把字符串里的 // 当注释)
      out += c;
      i++;
      while (i < n) {
        const d = text[i];
        out += d;
        i++;
        if (d === "\\") {
          if (i < n) {
            out += text[i];
            i++;
          }
          continue;
        }
        if (d === '"') break;
      }
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    if (c === ",") {
      // 尾逗号:逗号后只有空白就是 } / ],且前面确实是值(不是 { [ ,)→ 丢掉逗号
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j++;
      let k = out.length - 1;
      while (k >= 0 && /\s/.test(out[k])) k--;
      const prev = k >= 0 ? out[k] : "";
      if ((text[j] === "}" || text[j] === "]") && prev !== "{" && prev !== "[" && prev !== ",") {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return JSON.parse(out) as T;
}

/**
 * JSON 文件的「严格程度」:
 * - strict:JSON.parse 直接过(Claude Code 这类客户端只认这个);
 * - jsonc :带注释/尾逗号,只有容错解析器能读 —— 客户端会**整份跳过**;
 * - broken:连容错解析也失败;
 * - empty :空文件/不存在。
 */
export type JsonStrictness = "empty" | "strict" | "jsonc" | "broken";

export function jsonStrictness(text: string): JsonStrictness {
  if (!text.trim()) return "empty";
  try {
    JSON.parse(text);
    return "strict";
  } catch {
    // 继续按 JSONC 再试一次
  }
  try {
    parseJsonc(text);
    return "jsonc";
  } catch {
    return "broken";
  }
}

/** 时间戳(用于备份文件名)。 */
export function timestamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

/** 内容指纹(FNV-1a 双通道 32 位):用于判断文件当前内容是否为本 app 上次写入。 */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/** 脱敏展示 token:保留首尾便于辨认。 */
export function maskToken(token: string): string {
  if (token.length <= 10) return "****";
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

/** 生成 URL 安全的随机 Token(32 字节 base64url,无 padding)。 */
export function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * YAML 标量安全引号:安全字符(含空格)直接输出,否则按 JSON 双引号转义。
 * 排除含 `: `(冒号+空格)或 ` #`(空格+井号)的值——这两种会让 plain scalar 语义改变。
 */
export function yamlQuote(value: string): string {
  if (value.length > 0 && /^[A-Za-z0-9_./:?=&%~+@ -]+$/.test(value) && !/: | #/.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

/** 反转 YAML 标量引号(仅用于状态展示)。 */
export function unquoteYaml(s: string): string {
  const v = s.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  return v;
}

// ---------------------------------------------------------------------------
// YAML 块定位(缩进感知的文本级补丁,dsh/omp 共用)
// ---------------------------------------------------------------------------

/** 在 [from, to) 区域内定位 `key:` 行(可限定缩进)。 */
export function findKeyInRegion(
  text: string,
  from: number,
  to: number,
  key: string,
  exactIndent?: number,
): { start: number; end: number; indent: number } | null {
  const region = text.slice(from, to);
  const re = new RegExp(`^( *)${escapeRegExp(key)}:(?:[ \\t]|$)`, "m");
  const m = re.exec(region);
  if (!m) return null;
  if (exactIndent !== undefined && m[1].length !== exactIndent) return null;
  const lineStart = from + m.index;
  const lineEnd = text.indexOf("\n", lineStart);
  const end = lineEnd === -1 ? text.length : lineEnd;
  return { start: lineStart, end, indent: m[1].length };
}

/** 行尾后的下一个位置(跳过换行符)。 */
export function lineAfter(text: string, lineEnd: number): number {
  return lineEnd < text.length && text[lineEnd] === "\n" ? lineEnd + 1 : text.length;
}

/** 块体的结束位置:第一个缩进 <= blockIndent 的非空非注释行。 */
export function blockBodyEnd(text: string, bodyStart: number, blockIndent: number, limit: number): number {
  let pos = bodyStart;
  while (pos < limit) {
    const lineEnd = text.indexOf("\n", pos);
    const end = lineEnd === -1 ? limit : lineEnd + 1;
    const line = text.slice(pos, end);
    const content = line.trimStart();
    if (content.length > 0 && !content.startsWith("#")) {
      const indent = line.length - line.trimStart().length;
      if (indent <= blockIndent) return pos;
    }
    pos = end;
  }
  return limit;
}

/** 键行是否带内联值(flow style 等,直接报错要求手动编辑)。 */
export function headerHasInlineContent(text: string, headerStart: number, headerEnd: number): boolean {
  const line = text.slice(headerStart, headerEnd);
  const colonIdx = line.indexOf(":");
  const rest = line.slice(colonIdx + 1).trim();
  return rest.length > 0 && !rest.startsWith("#");
}

// ---------------------------------------------------------------------------
// 管理键合并(块内逐键 upsert:只改我们管理的键,其余行原样保留)
// 移植自 pi-agent-dispenser lib/config-io.ts,语义保持一致:幂等、保留外来内容。
// ---------------------------------------------------------------------------

export type TextOp = { start: number; end: number; replacement: string };

/** 从后往前应用区间操作,保证偏移在前序操作后仍有效(同一位置时按输入顺序)。 */
export function applyTextOps(text: string, ops: TextOp[]): string {
  let out = text;
  for (const op of [...ops].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, op.start) + op.replacement + out.slice(op.end);
  }
  return out;
}

export type ManagedKey = {
  key: string;
  /** 替换文本行(已含缩进);null = 当前不适用,存在则移除。 */
  lines: string[] | null;
  /** true = 键行连同其子块一起处理(YAML 嵌套块/列表);false = 仅键行(内联值随行覆盖)。 */
  block?: boolean;
};

/** 区域内定位键行(TOML `key =` 或 YAML `key:`,限定精确缩进)。 */
function findKeyLine(
  text: string,
  from: number,
  to: number,
  key: string,
  separator: ":" | "=",
  exactIndent: number,
): { start: number; end: number; indent: number } | null {
  const region = text.slice(from, to);
  const re =
    separator === ":"
      ? new RegExp(`^( *)${escapeRegExp(key)}:(?:[ \\t]|$)`, "gm")
      : new RegExp(`^( *)${escapeRegExp(key)}[ \\t]*=`, "gm");
  for (const m of region.matchAll(re)) {
    if (m[1].length !== exactIndent) continue;
    const lineStart = from + m.index;
    const lineEnd = text.indexOf("\n", lineStart);
    return { start: lineStart, end: lineEnd === -1 ? text.length : lineEnd, indent: m[1].length };
  }
  return null;
}

/** 块体尾部空行的起始位置(替换/删除块时保留尾部空行,避免吃掉段间空行)。 */
export function trailingBlankStart(text: string, from: number, to: number): number {
  const body = text.slice(from, to);
  const m = body.match(/\n(?:[ \t]*\n)+$/);
  return m ? from + m.index! + 1 : to;
}

/**
 * 在 [from,to) 区域内规划「管理键」的区间操作:
 * - 已有键:block=true 时替换键行 + 子块,否则仅替换键行;lines=null 时移除;
 * - 缺失且 lines 非 null:插入到区域起始(其余行原位保留)。
 * 调用方随后用 applyTextOps 应用,并在应用后对比文本判断是否变化。
 */
export function planManagedKeyUpserts(
  text: string,
  region: { start: number; end: number },
  opts: { separator: ":" | "="; indent: number; keys: ManagedKey[] },
): TextOp[] {
  const ops: TextOp[] = [];
  const inserts: string[] = [];
  for (const k of opts.keys) {
    const found = findKeyLine(text, region.start, region.end, k.key, opts.separator, opts.indent);
    if (!found) {
      if (k.lines) inserts.push(...k.lines);
      continue;
    }
    if (!k.lines) {
      if (k.block) {
        // 连同子块一起移除(仅保留尾部空行)
        const bodyStart = lineAfter(text, found.end);
        const bodyEnd = blockBodyEnd(text, bodyStart, found.indent, region.end);
        const coreEnd = trailingBlankStart(text, bodyStart, bodyEnd);
        ops.push({ start: found.start, end: bodyEnd, replacement: text.slice(coreEnd, bodyEnd) });
      } else {
        ops.push({ start: found.start, end: lineAfter(text, found.end), replacement: "" });
      }
      continue;
    }
    if (k.block) {
      const bodyStart = lineAfter(text, found.end);
      const bodyEnd = blockBodyEnd(text, bodyStart, found.indent, region.end);
      const coreEnd = trailingBlankStart(text, bodyStart, bodyEnd);
      ops.push({
        start: found.start,
        end: bodyEnd,
        replacement: `${k.lines.join("\n")}\n${text.slice(coreEnd, bodyEnd)}`,
      });
    } else {
      ops.push({ start: found.start, end: found.end, replacement: k.lines.join("\n") });
    }
  }
  if (inserts.length > 0) {
    ops.push({ start: region.start, end: region.start, replacement: `${inserts.join("\n")}\n` });
  }
  return ops;
}

export type YamlListItem = { id: string; start: number; bodyStart: number; end: number; indent: number };

/**
 * 扫描 [from,to) 内同缩进的 `- <key>: <value>` 列表项(值经 unquoteYaml 反转义);
 * end 为下一项起始或 to(含尾部空行,替换时用 trailingBlankStart 拆分)。
 */
export function scanYamlListItems(text: string, from: number, to: number, key = "id"): YamlListItem[] {
  const region = text.slice(from, to);
  const re = new RegExp(`^([ \\t]*)-[ \\t]+${escapeRegExp(key)}[ \\t]*:[ \\t]*(.*)$`, "gm");
  const hits: Array<{ start: number; indent: number; id: string }> = [];
  for (const m of region.matchAll(re)) {
    hits.push({ start: from + m.index, indent: m[1].length, id: unquoteYaml(m[2].trim()) });
  }
  const listIndent = hits[0]?.indent;
  const items = hits.filter((h) => h.indent === listIndent);
  return items.map((h, i) => {
    const lineEnd = text.indexOf("\n", h.start);
    const bodyStart = lineEnd === -1 ? text.length : lineEnd + 1;
    return {
      id: h.id,
      start: h.start,
      bodyStart,
      end: i + 1 < items.length ? items[i + 1].start : to,
      indent: h.indent,
    };
  });
}

/** 列表项/块体的「尾部空行」文本(替换时原样带回)。 */
export function preserveTrailingBlanks(text: string, item: { bodyStart: number; end: number }): string {
  return text.slice(trailingBlankStart(text, item.bodyStart, item.end), item.end);
}
