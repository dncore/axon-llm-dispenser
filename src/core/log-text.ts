// 日志「普通 / 原始」双视图里的**普通模式**:把开发日志翻译成非开发人员也看得懂的话。
//
// 维护约定(长期):
// 1) 一条规则 = id + 正则 + 输出(字符串模板 `$1..` 或函数)+ 自测样例 example;
// 2) 正则**锚定整行**(^…$)并自己吃掉整行,避免只替换半句留下残渣;
// 3) 未命中任何规则的行**原样保留**——宁可露原文,也不猜错、不丢信息;
// 4) 新工具/新报错出现时,只加规则,不改渲染逻辑;样例即测试(test 会跑每条 example)。
// 原始模式永远可一键切回,所以规则不完美是可接受的。

export type LogKind = "info" | "error";

export type LogRule = {
  id: string;
  re: RegExp;
  /** 字符串 = 用 String.replace 模板($1..);函数 = 直接给出整行替换结果;空串 = 丢弃该行 */
  to: string | ((m: RegExpExecArray) => string);
  /** 只在错误块/普通块生效;缺省都生效 */
  when?: LogKind;
  example?: { raw: string; out: string };
};

// ---------------------------------------------------------------------------
// 错误原因(把 errno / HTTP 码翻译成人话)
// ---------------------------------------------------------------------------

/** 常见 errno 的可读解释;不认识的返回 null(调用方保留原文)。 */
export function describeErrno(text: string): string | null {
  const s = text.toLowerCase();
  if (/no such file or directory|os error 2\b|enoent/.test(s)) return "文件不存在(该工具可能还没安装,或还没配置过)";
  if (/permission denied|os error 13\b|eacces|eperm/.test(s)) return "没有写权限(检查文件所有者,或先退出正在运行的客户端)";
  if (/no space left|os error 28\b|enospc/.test(s)) return "磁盘空间不足";
  if (/resource busy|os error 16\b|ebusy/.test(s)) return "文件被占用(先退出正在运行的客户端)";
  if (/too many open files|emfile/.test(s)) return "打开的文件太多(稍后重试)";
  if (/is a directory|eisdir/.test(s)) return "路径指向的是目录,不是文件";
  if (/not a directory|enotdir/.test(s)) return "路径里有一段不是目录";
  if (/connection refused|econnrefused/.test(s)) return "连接被拒绝(目标服务没在运行,或端口不对)";
  if (/timed out|etimedout|timeout/.test(s)) return "请求超时(网络或网关响应太慢)";
  if (/failed to lookup address|enotfound|dns error|eai_again/.test(s)) return "域名解析失败(检查网络或 DNS)";
  if (/certificate|tls handshake|ssl routines|wrong version number/.test(s)) return "HTTPS 握手失败(确认地址该用 http 还是 https)";
  if (/network is unreachable|enetunreach/.test(s)) return "网络不可达(检查网络连接)";
  if (/reset by peer|econnreset/.test(s)) return "连接被对方断开(稍后重试)";
  return null;
}

/** HTTP 状态码 → 人话。 */
export function describeHttpStatus(code: number): string | null {
  switch (code) {
    case 400: return "请求参数不对(400)";
    case 401: return "密钥无效或已过期(401)";
    case 402: return "账户额度不足(402)";
    case 403: return "没有权限(403)";
    case 404: return "地址不对(404):接口不存在,检查 Base URL";
    case 408: return "请求超时(408)";
    case 413: return "请求内容太大(413)";
    case 429: return "请求太频繁(429),稍后再试";
    default:
      if (code >= 500 && code <= 599) return `服务器出错(${code}),稍后重试`;
      return null;
  }
}

// ---------------------------------------------------------------------------
// 规则表
// ---------------------------------------------------------------------------

export const LOG_RULES: LogRule[] = [
  // ---- 本 app 自己产生的错误串(带路径,优先于通用 errno 规则) ----
  {
    id: "fs-op-failed",
    re: /^(读取|写入|创建目录|删除)失败\s+([^:]+):\s*(.+)$/,
    to: (m) => {
      const why = describeErrno(m[3]) ?? m[3].trim();
      return `${m[1]}「${m[2]}」失败:${why}`;
    },
    when: "error",
    example: {
      raw: "读取失败 /Users/xxx/.codex/config.toml: No such file or directory (os error 2)",
      out: "读取「/Users/xxx/.codex/config.toml」失败:文件不存在(该工具可能还没安装,或还没配置过)",
    },
  },
  {
    id: "http-failed",
    re: /^请求\s+(\S+)\s+失败:\s*HTTP\s+(\d{3})\b.*$/i,
    to: (m) => describeHttpStatus(Number(m[2])) ?? `请求「${m[1]}」失败(HTTP ${m[2]})`,
    when: "error",
    example: { raw: "请求 http://gw/v1/models 失败: HTTP 401", out: "密钥无效或已过期(401)" },
  },
  {
    id: "http-status-anywhere",
    re: /^.*?\bHTTP[ /](\d{3})\b.*$/i,
    to: (m) => describeHttpStatus(Number(m[1])) ?? `服务器返回 HTTP ${m[1]}`,
    when: "error",
    example: { raw: "HTTP 404", out: "地址不对(404):接口不存在,检查 Base URL" },
  },

  // ---- 各工具自己吐的 raw 报错 ----
  {
    id: "claude-invalid-json",
    re: /^.*Invalid or malformed JSON \(line (\d+), column (\d+)\).*$/i,
    to: (m) => `配置文件第 ${m[1]} 行附近格式不对(常见是多了或少了逗号/引号)`,
    example: {
      raw: "Invalid or malformed JSON (line 52, column 3)",
      out: "配置文件第 52 行附近格式不对(常见是多了或少了逗号/引号)",
    },
  },
  {
    id: "json-syntax",
    re: /^.*(Unexpected token|Unexpected end of JSON|is not valid JSON|not valid JSON|JSON\.parse).*$/i,
    to: "配置内容不是合法 JSON:检查引号与逗号",
    example: { raw: "SyntaxError: Unexpected token } in JSON at position 120", out: "配置内容不是合法 JSON:检查引号与逗号" },
  },
  {
    id: "spawn-enoent",
    re: /^.*spawn\s+(\S+)\s+ENOENT.*$/i,
    to: (m) => `找不到命令「${m[1]}」:它可能没有安装`,
    example: { raw: "Error: spawn codex ENOENT", out: "找不到命令「codex」:它可能没有安装" },
  },
  {
    id: "npm-not-found",
    re: /^.*\bE404\b.*$/i,
    to: "npm 上找不到这个包或版本(检查包名/版本号是否正确)",
    example: { raw: "npm error code E404", out: "npm 上找不到这个包或版本(检查包名/版本号是否正确)" },
  },
  {
    id: "exit-code",
    re: /^.*(?:exit(?:ed)? code|退出码)\s*(\d+).*$/i,
    to: (m) => `命令执行失败(退出码 ${m[1]})`,
    example: { raw: "安装失败(退出码 1)", out: "命令执行失败(退出码 1)" },
  },
  {
    id: "errno-anywhere",
    re: /^.*(No such file or directory|Permission denied|os error \d+|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EACCES|EBUSY|ENOSPC|EAI_AGAIN|SSL routines|wrong version number|fetch failed|Network Error).*$/i,
    to: (m) => describeErrno(m[1]) ?? describeErrno(m[0]) ?? "操作失败(可切到「原始」看技术细节)",
    when: "error",
    example: { raw: "Error: connect ECONNREFUSED 127.0.0.1:17321", out: "连接被拒绝(目标服务没在运行,或端口不对)" },
  },

  // ---- 普通流程里值得翻译的行 ----
  {
    id: "backup-created",
    re: /^备份:\s*(.+)$/,
    to: "改动前的文件已备份:$1(需要时可从「还原」回滚)",
    when: "info",
    example: { raw: "备份: /Users/xxx/.codex/config.toml.bak-20261210093000", out: "改动前的文件已备份:/Users/xxx/.codex/config.toml.bak-20261210093000(需要时可从「还原」回滚)" },
  },
  {
    id: "backup-skipped",
    re: /^未新建备份.*$/,
    to: "这次没有新建备份(文件没有被动过,旧备份仍然保留)",
    when: "info",
    example: { raw: "未新建备份: 当前内容为本 app 上次写入(已有备份仍保留;文件被外部改动过才会再备份)", out: "这次没有新建备份(文件没有被动过,旧备份仍然保留)" },
  },
  {
    id: "already-latest",
    re: /^(.+?):\s*已是最新,未写入.*$/,
    to: "「$1」已经是最新的,本次没有改动",
    when: "info",
    example: { raw: "Codex: 已是最新,未写入(/Users/xxx/.codex/config.toml)", out: "「Codex」已经是最新的,本次没有改动" },
  },
  {
    id: "skipped-not-configured",
    re: /^(.+?):\s*跳过\(模型配置未接入本 app\)$/,
    to: "「$1」跳过:这个工具还没在本 app 里配置过",
    when: "info",
    example: { raw: "Grok: 跳过(模型配置未接入本 app)", out: "「Grok」跳过:这个工具还没在本 app 里配置过" },
  },
  {
    id: "connected-models",
    re: /^连接成功,拉取到\s*(\d+)\s*个模型(.*)$/,
    to: "连接成功:共 $1 个模型$2",
    when: "info",
    example: { raw: "连接成功,拉取到 16 个模型(展示 15)", out: "连接成功:共 16 个模型(展示 15)" },
  },
  {
    id: "install-done",
    re: /^✔\s*(.+?)\s*安装完成$/,
    to: "「$1」安装完成",
    when: "info",
    example: { raw: "✔ @lphal/deepseek-tool-search@0.2.2-rc.2 安装完成", out: "「@lphal/deepseek-tool-search@0.2.2-rc.2」安装完成" },
  },
  {
    id: "shell-command",
    re: /^\$\s+(.+)$/,
    to: "执行命令:$1",
    when: "info",
    example: { raw: "$ npm install -g pkg", out: "执行命令:npm install -g pkg" },
  },
  {
    id: "config-file-of-agent",
    re: /^(.+?):\s*(\/.+\.(?:toml|json|jsonc|ya?ml))$/,
    to: "「$1」的配置文件:$2",
    when: "info",
    example: { raw: "Codex: /Users/xxx/.codex/config.toml", out: "「Codex」的配置文件:/Users/xxx/.codex/config.toml" },
  },

  // ---- 纯噪音:普通模式丢掉(原始模式仍完整保留) ----
  { id: "noise-npm", re: /^npm (notice|warn)\b.*$/i, to: "", when: "info" },
];

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

export type HumanBlock = {
  tone: "ok" | "info" | "warn" | "error";
  /** 能确定才给(如「「Codex」没有完成」),否则 null */
  title: string | null;
  items: string[];
};

function applyRule(rule: LogRule, line: string): string | null | undefined {
  const m = rule.re.exec(line);
  if (!m) return undefined;
  const out = typeof rule.to === "function" ? rule.to(m) : line.replace(rule.re, rule.to);
  const text = out.trim();
  return text.length === 0 ? null : text;
}

/** 命中第一条规则即返回;返回 undefined 表示没有规则命中(调用方保留原文)。 */
export function humanizeLine(line: string, kind: LogKind = "info"): string | null | undefined {
  for (const rule of LOG_RULES) {
    if (rule.when && rule.when !== kind) continue;
    const out = applyRule(rule, line);
    if (out !== undefined) return out;
  }
  return undefined;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** 把 `$HOME` 前缀缩成 `~`,普通人更容易对照文件管理器。 */
function shortenHome(line: string, home?: string): string {
  if (!home) return line;
  const h = home.replace(/\/+$/, "");
  return h.length > 1 ? line.split(h).join("~") : line;
}

/**
 * 把一个日志块翻译成普通模式内容。
 * 兼容策略:未命中的行原样保留(各工具自己的 raw 报错照旧可见),
 * 只有明确认识的模式才改写或丢弃。
 */
export function humanizeBlock(
  kind: LogKind,
  lines: string[],
  opts?: { home?: string },
): HumanBlock {
  const clean = lines.map((l) => l.replace(ANSI, "").replace(/\s+$/, ""));
  const raw = clean.join("\n");

  let rest = clean;
  let title: string | null = null;
  if (kind === "error") {
    // 常见形态「Codex 配置: Error: …」——把标签提成标题,正文只留原因
    const m = /^([^:：]{1,40})[:：]\s*(?:Error:\s*)?(.+)$/.exec(clean[0] ?? "");
    if (m) {
      title = `「${m[1]}」没有完成`;
      rest = [m[2], ...clean.slice(1)];
    }
  }

  const items: string[] = [];
  for (const line of rest) {
    const text = shortenHome(line, opts?.home);
    if (!text.trim()) continue;
    const mapped = humanizeLine(text, kind);
    if (mapped === null) continue; // 规则要求丢弃
    items.push(mapped ?? text); // 没命中:原样保留
  }

  const tone: HumanBlock["tone"] = kind === "error"
    ? "error"
    : /失败|⚠|error/i.test(raw)
      ? "warn"
      : "info";
  return { tone, title, items };
}
