import { describe, expect, it } from "vitest";
import { blankProfile } from "./appconfig";
import {
  candidateToProfile,
  collectImportCandidates,
  deriveBaseUrlFromAnthropic,
  inferEndpoints,
  mergeCandidateIntoProfile,
  normEndpoint,
  type ImportInventory,
} from "./profile-import";

const inv = (
  tool: string,
  label: string,
  entries: { name: string; baseUrl: string | null; apiKey: string | null; active?: boolean }[],
): ImportInventory => ({
  tool,
  label,
  entries: entries.map((e) => ({ name: e.name, baseUrl: e.baseUrl, apiKey: e.apiKey, active: e.active ?? false })),
});

describe("normEndpoint / deriveBaseUrlFromAnthropic / inferEndpoints", () => {
  it("归一化与 Anthropic 端点反推 Base URL", () => {
    expect(normEndpoint("  https://gw.example/v1/  ")).toBe("https://gw.example/v1");
    expect(deriveBaseUrlFromAnthropic("http://host:11636/api/anthropic")).toBe("http://host:11636/api/v1");
    expect(deriveBaseUrlFromAnthropic("https://gw.example/anthropic/")).toBe("https://gw.example/v1");
    expect(deriveBaseUrlFromAnthropic("https://gw.example/custom")).toBe("https://gw.example/custom");
  });

  it("inferEndpoints:anthropic 反推 base;openai/codex 反推 anthropic;codex 同时记 chatgpt 端点", () => {
    expect(inferEndpoints({ url: "http://host:11636/api/anthropic", kind: "anthropic" })).toEqual({
      baseUrl: "http://host:11636/api/v1",
      anthropicBaseUrl: "http://host:11636/api/anthropic",
      chatgptBaseUrl: "",
    });
    expect(inferEndpoints({ url: "https://gw.example/v1", kind: "openai" })).toEqual({
      baseUrl: "https://gw.example/v1",
      anthropicBaseUrl: "https://gw.example/api/anthropic",
      chatgptBaseUrl: "",
    });
    expect(inferEndpoints({ url: "https://gw.example/api/v1", kind: "codex" })).toEqual({
      baseUrl: "https://gw.example/api/v1",
      anthropicBaseUrl: "https://gw.example/api/anthropic",
      chatgptBaseUrl: "https://gw.example/api/v1",
    });
  });
});

describe("collectImportCandidates", () => {
  it("Claude 的 anthropic 端点 + Codex 的 base_url(同 Key)合并成一条候选", () => {
    const list = collectImportCandidates([
      inv("claude", "Claude Code", [{ name: "env", baseUrl: "http://host:11636/api/anthropic", apiKey: "K", active: true }]),
      inv("codex", "Codex", [{ name: "magene", baseUrl: "http://host:11636/api/v1", apiKey: "K", active: true }]),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      baseUrl: "http://host:11636/api/v1",
      apiKey: "K",
      anthropicBaseUrl: "http://host:11636/api/anthropic",
      chatgptBaseUrl: "http://host:11636/api/v1",
      provider: "magene",
      active: true,
    });
    expect(list[0].sources.map((s) => s.tool)).toEqual(["codex", "claude"]);
  });

  it("只有 Claude 配置时:anthropic 端点反推 base,provider 回落到默认名", () => {
    const list = collectImportCandidates([
      inv("claude", "Claude Code", [{ name: "env", baseUrl: "https://gw.example/api/anthropic", apiKey: "K", active: true }]),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      baseUrl: "https://gw.example/api/v1",
      anthropicBaseUrl: "https://gw.example/api/anthropic",
      chatgptBaseUrl: "",
      provider: "axon",
    });
  });

  it("同 baseUrl 同 apiKey 但 provider 名不同 → 算同一条(名字不参与去重);active 的名字优先", () => {
    const list = collectImportCandidates([
      inv("pi", "Pi agent", [{ name: "old-name", baseUrl: "https://gw.example/v1", apiKey: "K" }]),
      inv("opencode", "OpenCode", [{ name: "gw-active", baseUrl: "https://gw.example/v1/", apiKey: "K", active: true }]),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].provider).toBe("gw-active");
    expect(list[0].sources.map((s) => s.tool)).toEqual(["pi", "opencode"]);
  });

  it("apiKey 不同则保留为两条候选", () => {
    const list = collectImportCandidates([
      inv("codex", "Codex", [{ name: "a", baseUrl: "https://gw.example/api/v1", apiKey: "K1", active: true }]),
      inv("codex", "Codex", [{ name: "b", baseUrl: "https://gw.example/api/v1", apiKey: "K2" }]),
    ]);
    expect(list).toHaveLength(2);
  });

  it("缺 baseUrl 或 apiKey 的条目不导入;skipUrl 可跳过本机转换代理地址", () => {
    const list = collectImportCandidates(
      [
        inv("codex", "Codex", [
          { name: "axon", baseUrl: "http://localhost:17321/api/v1", apiKey: "K", active: true },
          { name: "nokey", baseUrl: "https://gw.example/v1", apiKey: null },
          { name: "gw", baseUrl: "https://gw.example/v1", apiKey: "K" },
        ]),
        inv("claude", "Claude Code", [{ name: "env", baseUrl: "http://localhost:17322", apiKey: "K" }]),
      ],
      { skipUrl: (u) => u.startsWith("http://localhost:1732") },
    );
    expect(list).toHaveLength(1);
    expect(list[0].baseUrl).toBe("https://gw.example/v1");
    expect(list[0].sources.map((s) => s.tool)).toEqual(["codex"]);
  });

  it("Claude 的 …/api/anthropic 反推的 …/api/v1 与显式 …/v1 同源同 Key 时合并到显式那条", () => {
    const list = collectImportCandidates([
      inv("claude", "Claude Code", [{ name: "env", baseUrl: "https://gw.example/api/anthropic", apiKey: "K", active: true }]),
      inv("codex", "Codex", [{ name: "gw", baseUrl: "https://gw.example/v1", apiKey: "K", active: true }]),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].baseUrl).toBe("https://gw.example/v1");
    expect(list[0].anthropicBaseUrl).toBe("https://gw.example/api/anthropic");
    expect(list[0].chatgptBaseUrl).toBe("https://gw.example/v1");
  });

  it("非法 provider 名(带空格等)不采用,回落默认或另一个合法名", () => {
    const list = collectImportCandidates([
      inv("dsh", "dsh", [{ name: "bad name!", baseUrl: "https://gw.example/v1", apiKey: "K", active: true }]),
    ]);
    expect(list[0].provider).toBe("axon");
  });
});

describe("candidateToProfile / mergeCandidateIntoProfile", () => {
  it("候选转 profile:字段齐全、显示名留空(继承 provider)", () => {
    const p = candidateToProfile({
      baseUrl: "https://gw.example/v1",
      apiKey: "K",
      anthropicBaseUrl: "https://gw.example/api/anthropic",
      chatgptBaseUrl: "https://gw.example/v1",
      provider: "gw",
      active: true,
      sources: [],
    });
    expect(p.provider).toBe("gw");
    expect(p.displayName).toBe("");
    expect(p.baseUrl).toBe("https://gw.example/v1");
    expect(p.apiKey).toBe("K");
    expect(p.anthropicBaseUrl).toBe("https://gw.example/api/anthropic");
    expect(p.chatgptBaseUrl).toBe("https://gw.example/v1");
    expect(p.id).toBeTruthy();
  });

  it("合并进已有 profile:只补空字段,不覆盖已有值", () => {
    const existing = { ...blankProfile(), baseUrl: "https://gw.example/v1", apiKey: "K", anthropicBaseUrl: "" };
    const merged = mergeCandidateIntoProfile(existing, {
      baseUrl: "https://gw.example/v1",
      apiKey: "K",
      anthropicBaseUrl: "https://gw.example/api/anthropic",
      chatgptBaseUrl: "https://gw.example/v1",
      provider: "x",
      active: false,
      sources: [],
    });
    expect(merged.anthropicBaseUrl).toBe("https://gw.example/api/anthropic");
    expect(merged.chatgptBaseUrl).toBe("https://gw.example/v1");
    // 已有值不被覆盖
    const kept = mergeCandidateIntoProfile(
      { ...existing, anthropicBaseUrl: "https://keep.example/api/anthropic", chatgptBaseUrl: "https://keep.example/v1" },
      {
        baseUrl: "https://gw.example/v1",
        apiKey: "K",
        anthropicBaseUrl: "https://gw.example/api/anthropic",
        chatgptBaseUrl: "https://gw.example/v1",
        provider: "x",
        active: false,
        sources: [],
      },
    );
    expect(kept.anthropicBaseUrl).toBe("https://keep.example/api/anthropic");
    expect(kept.chatgptBaseUrl).toBe("https://keep.example/v1");
  });
});
