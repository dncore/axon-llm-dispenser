import { describe, expect, it } from "vitest";
import {
  MCP_SEARCH_FLAG,
  checkMcpEntry,
  deepseekSpec,
  patchMcp,
  readMcpEntry,
  removeMcpEntry,
  toolBaseCandidates,
  type McpFormat,
  type McpServerSpec,
} from "./mcp";

const BASE = "http://gw.example:11636/api/v1";
const EXE = "/Applications/Axon.app/Contents/MacOS/Axon";
const spec = (over: Partial<{ apiKey: string; toolsBase: string; exePath: string }> = {}): McpServerSpec =>
  deepseekSpec({
    apiKey: over.apiKey ?? "user_test",
    toolsBase: over.toolsBase ?? `${BASE}/tools`,
    exePath: over.exePath ?? EXE,
  });

const ROUND: McpFormat[] = ["codex", "grok", "claude", "pi", "omp", "opencode", "hermes", "dsh", "workbuddy", "codebuddy"];

describe("toolBaseCandidates", () => {
  it("baseUrl 后接 /tools 优先,再退到 origin 的两个别名", () => {
    expect(toolBaseCandidates("http://gw.example:11636/api/v1")).toEqual([
      "http://gw.example:11636/api/v1/tools",
      "http://gw.example:11636/v1/tools",
    ]);
  });

  it("去掉末尾斜杠;非绝对 URL 只给直接拼接", () => {
    expect(toolBaseCandidates("http://h:1/v1/")).toEqual(["http://h:1/v1/tools", "http://h:1/api/v1/tools"]);
    expect(toolBaseCandidates("gw/v1")).toEqual(["gw/v1/tools"]);
    expect(toolBaseCandidates("")).toEqual([]);
  });
});

describe("deepseekSpec", () => {
  it("command 指向 app 自身 + --mcp-search + 三个 env", () => {
    const s = spec();
    expect(s.command).toBe(EXE);
    expect(s.args).toEqual([MCP_SEARCH_FLAG]);
    expect(s.env).toEqual({
      DEEPSEEK_API_KEY: "user_test",
      DEEPSEEK_SEARCH_API_BASE_URL: `${BASE}/tools`,
      DEEPSEEK_FETCH_API_BASE_URL: `${BASE}/tools`,
    });
  });

  it("缺少可执行文件路径时报错", () => {
    expect(() => spec({ exePath: "  " })).toThrow(/可执行文件路径/);
  });
});

describe.each(ROUND)("%s 写入器", (format) => {
  it("空文件写入 → 读回一致 → 再写一次文本不变(幂等)", () => {
    const first = patchMcp("", spec(), format);
    const back = readMcpEntry(first.text, "deepseek-search", format);
    expect(back).not.toBeNull();
    expect(back!.command).toBe(EXE);
    expect(back!.args).toEqual(spec().args);
    expect(back!.env.DEEPSEEK_API_KEY).toBe("user_test");

    const second = patchMcp(first.text, spec(), format);
    expect(second.text).toBe(first.text);
  });

  it("改 key 后原地更新,读回反映新值", () => {
    const first = patchMcp("", spec(), format);
    const second = patchMcp(first.text, spec({ apiKey: "user_new" }), format);
    expect(second.text).not.toBe(first.text);
    expect(readMcpEntry(second.text, "deepseek-search", format)!.env.DEEPSEEK_API_KEY).toBe("user_new");
  });

  it("移除后读回为 null;再移除一次不产生变化", () => {
    const first = patchMcp("", spec(), format);
    const removed = removeMcpEntry(first.text, "deepseek-search", format);
    expect(readMcpEntry(removed.text, "deepseek-search", format)).toBeNull();
    const again = removeMcpEntry(removed.text, "deepseek-search", format);
    expect(again.text).toBe(removed.text);
    expect(again.changes).toEqual([]);
  });
});

describe("Windows 路径(含反斜杠与空格)", () => {
  const winExe = "C:\\Users\\dean Wang\\AppData\\Local\\Axon\\axon-llm-dispenser.exe";
  const winSpec = (): McpServerSpec =>
    deepseekSpec({ apiKey: "user_test", toolsBase: `${BASE}/tools`, exePath: winExe });

  it.each(ROUND)("%s 写入/读回保留原始路径且幂等", (format) => {
    const first = patchMcp("", winSpec(), format);
    const back = readMcpEntry(first.text, "deepseek-search", format);
    expect(back).not.toBeNull();
    expect(back!.command).toBe(winExe);
    expect(back!.args).toEqual([MCP_SEARCH_FLAG]);
    expect(patchMcp(first.text, winSpec(), format).text).toBe(first.text);
  });
});

describe("TOML(Codex / Grok)", () => {
  const existing = `model = "ax"\n\n[model_providers.axon]\nbase_url = "http://gw/v1"\n\n[mcp_servers.other]\ncommand = "node"\nargs = ["x.js"]\n`;

  it("保留既有表与其它 mcp_servers 条目", () => {
    const out = patchMcp(existing, spec(), "codex").text;
    expect(out).toContain(`model = "ax"`);
    expect(out).toContain("[model_providers.axon]");
    expect(out).toContain("[mcp_servers.other]");
    expect(out).toContain("[mcp_servers.deepseek-search]");
    expect(out).toContain("[mcp_servers.deepseek-search.env]");
    expect(out).toContain("startup_timeout_sec = 120");
  });

  it("更新已有块时不吃掉后面的表", () => {
    const out1 = patchMcp(existing, spec(), "codex").text;
    const out2 = patchMcp(out1, spec({ apiKey: "user_2" }), "codex").text;
    expect(out2).toContain("[mcp_servers.other]");
    expect(out2).toContain('DEEPSEEK_API_KEY = "user_2"');
    expect((out2.match(/\[mcp_servers\.deepseek-search\]/g) ?? []).length).toBe(1);
  });
});

describe("JSON(Claude / Pi / omp / OpenCode)", () => {
  it("Claude:~/.claude.json 顶层 mcpServers,保留 projects 等其它键", () => {
    const src = JSON.stringify({ numStartups: 7, projects: { "/a": { allowedTools: [] } } }, null, 2);
    const out = patchMcp(src, spec(), "claude").text;
    const doc = JSON.parse(out);
    expect(doc.numStartups).toBe(7);
    expect(doc.projects["/a"]).toEqual({ allowedTools: [] });
    expect(doc.mcpServers["deepseek-search"].command).toBe(EXE);
  });

  it("omp 必须带 type=stdio", () => {
    const doc = JSON.parse(patchMcp("", spec(), "omp").text);
    expect(doc.mcpServers["deepseek-search"].type).toBe("stdio");
  });

  it("WorkBuddy / CodeBuddy:同样是 mcpServers + type=stdio", () => {
    for (const kind of ["workbuddy", "codebuddy"] as const) {
      const doc = JSON.parse(patchMcp("", spec(), kind).text);
      expect(doc.mcpServers["deepseek-search"].type).toBe("stdio");
      expect(doc.mcpServers["deepseek-search"].command).toBe(EXE);
    }
  });

  it("文件带 UTF-8 BOM 也能读写(WorkBuddy 的 JSON.parse 遇 BOM 会整份失效)", () => {
    const src = "﻿" + JSON.stringify({ mcpServers: { existing: { command: "x" } } }, null, 2);
    const out = patchMcp(src, spec(), "workbuddy").text;
    expect(out.charCodeAt(0)).toBe("{".charCodeAt(0)); // 写回时不再带 BOM
    const doc = JSON.parse(out); // 带 BOM 这里会抛
    expect(doc.mcpServers.existing.command).toBe("x");
    expect(doc.mcpServers["deepseek-search"].command).toBe(EXE);
    expect(readMcpEntry(src, "deepseek-search", "workbuddy")).toBeNull(); // 原文件里没有,但解析没崩
  });

  it("WorkBuddy / CodeBuddy 保留 mcp.json 里已有的其它 server", () => {
    const src = JSON.stringify({ mcpServers: { existing: { type: "stdio", command: "x" } } });
    const doc = JSON.parse(patchMcp(src, spec(), "codebuddy").text);
    expect(doc.mcpServers.existing.command).toBe("x");
    expect(doc.mcpServers["deepseek-search"]).toBeTruthy();
  });

  it("OpenCode:command 是数组、env 叫 environment", () => {
    const doc = JSON.parse(patchMcp("", spec(), "opencode").text);
    const e = doc.mcp["deepseek-search"];
    expect(e.type).toBe("local");
    expect(e.command).toEqual([EXE, MCP_SEARCH_FLAG]);
    expect(e.environment.DEEPSEEK_API_KEY).toBe("user_test");
    expect(e.enabled).toBe(true);
  });

  it("OpenCode 已存在条目保留自定义键(不整条覆盖)", () => {
    const src = JSON.stringify({ mcp: { "deepseek-search": { type: "local", command: ["x"], timeout: 9999 } } });
    const doc = JSON.parse(patchMcp(src, spec(), "opencode").text);
    expect(doc.mcp["deepseek-search"].timeout).toBe(9999);
    expect(doc.mcp["deepseek-search"].command[0]).toBe(EXE);
  });
});

describe("YAML(Hermes)", () => {
  const existing = `providers:\n  axon:\n    base_url: http://gw/v1\nmodel:\n  provider: axon\n\nmcp_servers:\n  filesystem:\n    command: "npx"\n    args: ["-y", "fs"]\n`;

  it("保留 providers/model 与其它 MCP server", () => {
    const out = patchMcp(existing, spec(), "hermes").text;
    expect(out).toContain("  axon:\n");
    expect(out).toContain("  filesystem:");
    expect(out).toContain("  deepseek-search:");
    expect(out).toContain("DEEPSEEK_API_KEY: \"user_test\"");
  });

  it("更新时不重复条目", () => {
    const a = patchMcp(existing, spec(), "hermes").text;
    const b = patchMcp(a, spec({ apiKey: "user_3" }), "hermes").text;
    expect((b.match(/^ {2}deepseek-search:/gm) ?? []).length).toBe(1);
    expect(b).toContain('DEEPSEEK_API_KEY: "user_3"');
    expect(b).toContain("  filesystem:");
  });

  it("行内空映射可改写;行内非空拒绝(不丢用户数据)", () => {
    const out = patchMcp("mcp_servers: {}\n", spec(), "hermes").text;
    expect(out).toContain("mcp_servers:\n  deepseek-search:");
    expect(() => patchMcp("mcp_servers: [a, b]\n", spec(), "hermes")).toThrow(/行内写法/);
  });

  it("没有 mcp_servers 时追加到末尾", () => {
    const out = patchMcp("model:\n  provider: axon\n", spec(), "hermes").text;
    expect(out.endsWith("\n")).toBe(true);
    expect(out).toContain("mcp_servers:\n  deepseek-search:");
  });
});

describe("dsh(cordis.patch.yml)", () => {
  const withInsert = [
    "# 用户注释:保持不动",
    "- insert:",
    "    - id: llm-pi-ai",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: other",
    "",
    "- insert:",
    "    - id: another",
    "      name: '@x/y'",
    "",
  ].join("\n");

  it("追加到已有 - insert: 块,保留注释与其它补丁", () => {
    const out = patchMcp(withInsert, spec(), "dsh").text;
    expect(out).toContain("# 用户注释:保持不动");
    expect(out).toContain("- id: llm-pi-ai");
    expect(out).toContain("- id: deepseek-search-mcp");
    expect(out).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(readMcpEntry(out, "deepseek-search", "dsh")!.env.DEEPSEEK_API_KEY).toBe("user_test");
  });

  it("空文件新建 - insert: 块", () => {
    const out = patchMcp("", spec(), "dsh").text;
    expect(out.startsWith("- insert:")).toBe(true);
    expect(out).toContain("transport: stdio");
    expect(readMcpEntry(out, "deepseek-search", "dsh")).not.toBeNull();
  });

  it("幂等 + 改 key 后原位更新", () => {
    const a = patchMcp(withInsert, spec(), "dsh").text;
    expect(patchMcp(a, spec(), "dsh").text).toBe(a);
    const b = patchMcp(a, spec({ apiKey: "user_9" }), "dsh").text;
    expect((b.match(/deepseek-search-mcp/g) ?? []).length).toBe(1);
    expect(readMcpEntry(b, "deepseek-search", "dsh")!.env.DEEPSEEK_API_KEY).toBe("user_9");
  });

  it("移除后不留空 insert 表头,其它补丁还在", () => {
    const a = patchMcp(withInsert, spec(), "dsh").text;
    const r = removeMcpEntry(a, "deepseek-search", "dsh");
    expect(readMcpEntry(r.text, "deepseek-search", "dsh")).toBeNull();
    expect(r.text).toContain("- id: llm-pi-ai");
    expect(r.text).toContain("- id: another");
    // 只有我们自己新建的那个 insert 被清掉;原有 2 个 insert 仍在
    expect((r.text.match(/^- insert:/gm) ?? []).length).toBe(2);
  });
});

describe("checkMcpEntry", () => {
  const want = spec();
  const bases = toolBaseCandidates(BASE);

  it("missing / ok / stale 三态", () => {
    expect(checkMcpEntry(null, want, bases).state).toBe("missing");
    const ok = patchMcp("", want, "codex").text;
    expect(checkMcpEntry(readMcpEntry(ok, "deepseek-search", "codex"), want, bases).state).toBe("ok");
    const stale = patchMcp("", spec({ apiKey: "user_old" }), "codex").text;
    expect(checkMcpEntry(readMcpEntry(stale, "deepseek-search", "codex"), want, bases).state).toBe("stale");
  });

  it("写成别名端点(/v1/tools)也算一致", () => {
    const alias = patchMcp("", spec({ toolsBase: "http://gw.example:11636/v1/tools" }), "claude").text;
    expect(checkMcpEntry(readMcpEntry(alias, "deepseek-search", "claude"), want, bases).state).toBe("ok");
  });

  it("旧的 npx 条目算待更新(升级后提示重新写入)", () => {
    const old = patchMcp(
      "",
      { ...want, command: "npx", args: ["-y", "@lphal/deepseek-tool-search@0.2.2-rc.2"] },
      "hermes",
    ).text;
    const r = checkMcpEntry(readMcpEntry(old, "deepseek-search", "hermes"), want, bases);
    expect(r.state).toBe("stale");
    expect(r.detail).toContain("npx");
  });
});
