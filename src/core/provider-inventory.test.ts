import { describe, expect, it } from "vitest";

import { inventoryFor, removeProviders, setActiveProviderInTexts } from "./provider-inventory";

const OPTS = {
  providerName: "axon",
  wantBaseUrl: "https://gw.example/v1",
  wantApiKey: "sk-test",
};

function names(inv: ReturnType<typeof inventoryFor>): string[] {
  return inv.entries.map((e) => e.name);
}

function entry(inv: ReturnType<typeof inventoryFor>, name: string) {
  const found = inv.entries.find((e) => e.name === name);
  expect(found, `entry ${name}`).toBeTruthy();
  return found!;
}

describe("provider inventory: Codex", () => {
  const config = [
    'model_provider = "axon2"',
    'model = "gpt-6.2-sol"',
    "",
    "[model_providers.axon]",
    'base_url = "https://gw.example/v1"',
    'experimental_bearer_token = "sk-test"',
    "",
    "[model_providers.axon2]",
    'base_url = "https://gw.example/v1/"',
    'experimental_bearer_token = "sk-test"',
    "",
    "[model_providers.old]",
    'base_url = "https://gw.example/v1"',
    'experimental_bearer_token = "sk-test"',
    "",
    "[model_providers.other]",
    'base_url = "https://other.example/v1"',
    'experimental_bearer_token = "sk-test"',
    "",
  ].join("\n");

  it("标注 active / 本 app 名称 / 同凭据重复项", () => {
    const inv = inventoryFor("codex", { config }, OPTS);
    expect(inv.activeName).toBe("axon2");
    expect(names(inv)).toEqual(["axon", "axon2", "old", "other"]);
    expect(inv.duplicateCount).toBe(3); // axon + axon2 + old
    expect(entry(inv, "axon2").active).toBe(true);
    expect(entry(inv, "axon").appName).toBe(true);
    expect(entry(inv, "axon2").matchesCurrent).toBe(true);
    expect(entry(inv, "axon2").removable).toBe(false);
    expect(entry(inv, "axon").removable).toBe(false);
    expect(entry(inv, "old").removable).toBe(true);
    expect(entry(inv, "other").matchesCurrent).toBe(false);
    expect(entry(inv, "other").removable).toBe(false);
  });

  it("只删点名的同凭据 provider，保留 active / 本 app / 其它凭据", () => {
    const r = removeProviders("codex", { config }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    expect(r.texts.config).toContain("[model_providers.axon]");
    expect(r.texts.config).toContain("[model_providers.axon2]");
    expect(r.texts.config).toContain("[model_providers.other]");
    expect(r.texts.config).not.toContain("[model_providers.old]");
  });
});

describe("provider inventory: Grok", () => {
  const config = [
    "[model_providers.axon]",
    'base_url = "https://gw.example/v1"',
    'api_key = "sk-test"',
    "",
    "[model_providers.old]",
    'base_url = "https://gw.example/v1"',
    'api_key = "sk-test"',
    "",
    "[model.gpt-6.2-sol]",
    'model_provider = "axon"',
    "",
  ].join("\n");

  it("按 model 块引用数保护 provider", () => {
    const inv = inventoryFor("grok", { config }, OPTS);
    expect(inv.activeName).toBeNull();
    expect(entry(inv, "axon").refs).toBe(1);
    expect(entry(inv, "axon").removable).toBe(false);
    expect(entry(inv, "old").refs).toBe(0);
    expect(entry(inv, "old").removable).toBe(true);
    expect(inv.duplicateCount).toBe(2);
  });

  it("删除未被引用的 provider", () => {
    const r = removeProviders("grok", { config }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    expect(r.texts.config).toContain("[model_providers.axon]");
    expect(r.texts.config).not.toContain("[model_providers.old]");
    expect(r.texts.config).toContain("[model.gpt-6.2-sol]");
  });
});

describe("provider inventory: Reasonix", () => {
  const config = [
    'default_model = "axon2"',
    "",
    "[[providers]]",
    'name = "axon"',
    'base_url = "https://gw.example/v1"',
    'api_key_env = "AXON_KEY"',
    'models = ["m1"]',
    "",
    "[[providers]]",
    'name = "axon2"',
    'base_url = "https://gw.example/v1"',
    'api_key_env = "AXON2_KEY"',
    'models = ["m1"]',
    "",
    "[[providers]]",
    'name = "old"',
    'base_url = "https://gw.example/v1"',
    'api_key_env = "OLD_KEY"',
    'models = ["m1"]',
    "",
  ].join("\n");
  const env = ["AXON_KEY=sk-test", "AXON2_KEY=sk-test", "OLD_KEY=sk-test", ""].join("\n");

  it("active 来自顶层 default_model", () => {
    const inv = inventoryFor("reasonix", { config, env }, OPTS);
    expect(inv.activeName).toBe("axon2");
    expect(entry(inv, "axon2").active).toBe(true);
    expect(entry(inv, "old").removable).toBe(true);
    expect(inv.duplicateCount).toBe(3);
  });

  it("删除 [[providers]] 块且保留 default_model", () => {
    const r = removeProviders("reasonix", { config, env }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    expect(r.texts.config).toContain('default_model = "axon2"');
    expect(r.texts.config).toContain('name = "axon"');
    expect(r.texts.config).toContain('name = "axon2"');
    expect(r.texts.config).not.toContain('name = "old"');
  });
});

describe("provider inventory: dsh", () => {
  const settings = [
    "llm-pi-ai:",
    "  providers:",
    "    axon:",
    "      baseURL: https://gw.example/v1",
    "      apiKeyEnv: AXON_KEY",
    "      models:",
    "        - id: m1",
    "    axon2:",
    "      baseURL: https://gw.example/v1",
    "      apiKeyEnv: AXON2_KEY",
    "      models:",
    "        - id: m1",
    "    old:",
    "      baseURL: https://gw.example/v1",
    "      apiKeyEnv: OLD_KEY",
    "      models:",
    "        - id: m1",
    "agent-default-model:",
    "  provider: axon2",
    "  model: m1",
    "",
  ].join("\n");
  const credentials = ["AXON_KEY: sk-test", "AXON2_KEY: sk-test", "OLD_KEY: sk-test", ""].join("\n");

  it("active 来自 agent-default-model.provider", () => {
    const inv = inventoryFor("dsh", { settings, credentials }, OPTS);
    expect(inv.activeName).toBe("axon2");
    expect(entry(inv, "old").removable).toBe(true);
    expect(entry(inv, "axon2").removable).toBe(false);
    expect(inv.duplicateCount).toBe(3);
  });

  it("只删 settings.yaml 的 provider 路由", () => {
    const r = removeProviders("dsh", { settings, credentials }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    expect(r.texts.settings).not.toContain("    old:");
    expect(r.texts.settings).toContain("    axon:");
    expect(r.texts.settings).toContain("    axon2:");
  });
});

describe("provider inventory: Pi", () => {
  const provider = (name: string) => ({
    baseUrl: "https://gw.example/v1",
    apiKey: "sk-test",
    models: [{ id: `${name}-m1` }],
  });
  const models = JSON.stringify(
    {
      providers: {
        axon: provider("axon"),
        axon2: provider("axon2"),
        old: provider("old"),
        other: { baseUrl: "https://other.example/v1", apiKey: "sk-test", models: [] },
      },
    },
    null,
    2,
  );
  const settings = JSON.stringify({ defaultProvider: "axon2", defaultModel: "axon2-m1" }, null, 2);

  it("active 来自 settings.json.defaultProvider", () => {
    const inv = inventoryFor("pi", { models, settings }, OPTS);
    expect(inv.activeName).toBe("axon2");
    expect(entry(inv, "axon2").modelCount).toBe(1);
    expect(entry(inv, "old").removable).toBe(true);
    expect(entry(inv, "other").matchesCurrent).toBe(false);
  });

  it("删除 providers 的键", () => {
    const r = removeProviders("pi", { models, settings }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    const doc = JSON.parse(r.texts.models) as { providers: Record<string, unknown> };
    expect(doc.providers.axon).toBeTruthy();
    expect(doc.providers.axon2).toBeTruthy();
    expect(doc.providers.old).toBeUndefined();
  });
});

describe("provider inventory: omp", () => {
  const models = [
    "providers:",
    "  axon:",
    "    baseUrl: https://gw.example/v1",
    "    apiKey: sk-test",
    "    models:",
    "      - id: m1",
    "  old:",
    "    baseUrl: https://gw.example/v1",
    "    apiKey: sk-test",
    "    models:",
    "      - id: m1",
    "",
  ].join("\n");

  it("无 active 选择器,同凭据条目可清理", () => {
    const inv = inventoryFor("omp", { models }, OPTS);
    expect(inv.activeName).toBeNull();
    expect(entry(inv, "old").removable).toBe(true);
    expect(inv.duplicateCount).toBe(2);
  });

  it("删除 provider 块", () => {
    const r = removeProviders("omp", { models }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    expect(r.texts.models).toContain("  axon:");
    expect(r.texts.models).not.toContain("  old:");
  });
});

describe("provider inventory: OpenCode", () => {
  const config = JSON.stringify(
    {
      model: "axon2/m1",
      provider: {
        axon: { options: { baseURL: "https://gw.example/v1" }, models: { m1: {} } },
        axon2: { options: { baseURL: "https://gw.example/v1" }, models: { m1: {} } },
        old: { options: { baseURL: "https://gw.example/v1" }, models: { m1: {} } },
      },
    },
    null,
    2,
  );
  const auth = JSON.stringify(
    { axon: { key: "sk-test" }, axon2: { key: "sk-test" }, old: { key: "sk-test" } },
    null,
    2,
  );

  it("active 来自顶层 model 的 provider 前缀", () => {
    const inv = inventoryFor("opencode", { config, auth }, OPTS);
    expect(inv.activeName).toBe("axon2");
    expect(entry(inv, "old").removable).toBe(true);
  });

  it("只删 opencode.json 的 provider 段", () => {
    const r = removeProviders("opencode", { config, auth }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    const doc = JSON.parse(r.texts.config) as { provider: Record<string, unknown> };
    expect(doc.provider.axon).toBeTruthy();
    expect(doc.provider.axon2).toBeTruthy();
    expect(doc.provider.old).toBeUndefined();
  });
});

describe("provider inventory: Hermes", () => {
  const config = [
    "providers:",
    "  axon:",
    "    base_url: https://gw.example/v1",
    "    api_key: sk-test",
    "    models:",
    "      m1:",
    "        context_length: 1000",
    "  axon2:",
    "    base_url: https://gw.example/v1",
    "    api_key: sk-test",
    "    models:",
    "      m1:",
    "        context_length: 1000",
    "  old:",
    "    base_url: https://gw.example/v1",
    "    api_key: sk-test",
    "    models:",
    "      m1:",
    "        context_length: 1000",
    "model:",
    "  provider: axon2",
    "  default: m1",
    "",
  ].join("\n");

  it("active 来自 model.provider", () => {
    const inv = inventoryFor("hermes", { config }, OPTS);
    expect(inv.activeName).toBe("axon2");
    expect(entry(inv, "old").removable).toBe(true);
    expect(entry(inv, "axon2").removable).toBe(false);
  });

  it("删除 provider 条目", () => {
    const r = removeProviders("hermes", { config }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    expect(r.texts.config).toContain("  axon:");
    expect(r.texts.config).toContain("  axon2:");
    expect(r.texts.config).not.toContain("  old:");
  });
});

describe("provider inventory: Buddy", () => {
  const models = JSON.stringify(
    {
      models: [
        { id: "m1", name: "m1", vendor: "axon", apiKey: "sk-test", url: "https://gw.example/v1/chat/completions", maxInputTokens: 1, maxOutputTokens: 1, supportsToolCall: true, supportsImages: false, supportsReasoning: false },
        { id: "m1", name: "m1", vendor: "axon2", apiKey: "sk-test", url: "https://gw.example/v1/chat/completions", maxInputTokens: 1, maxOutputTokens: 1, supportsToolCall: true, supportsImages: false, supportsReasoning: false },
        { id: "m1", name: "m1", vendor: "old", apiKey: "sk-test", url: "https://gw.example/v1/chat/completions", maxInputTokens: 1, maxOutputTokens: 1, supportsToolCall: true, supportsImages: false, supportsReasoning: false },
      ],
    },
    null,
    2,
  );

  it("按 vendor 分组,active 为 null", () => {
    const inv = inventoryFor("workbuddy", { models }, { ...OPTS, appName: "axon" });
    expect(inv.activeName).toBeNull();
    expect(entry(inv, "old").removable).toBe(true);
    expect(entry(inv, "axon").appName).toBe(true);
    expect(inv.duplicateCount).toBe(3);
  });

  it("整组删除 vendor 条目", () => {
    const r = removeProviders("workbuddy", { models }, ["old"]);
    expect(r.removed).toEqual(["old"]);
    const doc = JSON.parse(r.texts.models) as { models: Array<{ vendor: string }> };
    expect(doc.models.map((m) => m.vendor)).toEqual(["axon", "axon2"]);
  });
});

describe("provider inventory: Claude", () => {
  const settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gw.example/v1/api/anthropic", ANTHROPIC_AUTH_TOKEN: "sk-test" } });

  it("只有一组 env,标记为不可清理", () => {
    const inv = inventoryFor("claude", { settings }, OPTS);
    expect(inv.activeName).toBe("env");
    expect(inv.entries).toHaveLength(1);
    expect(inv.entries[0].matchesCurrent).toBe(false); // 期望 URL 是 Anthropic 端点,不是 OpenAI base
    expect(inv.cleanupSupported).toBe(false);
  });
});

describe("provider inventory: 设为当前", () => {
  it("Codex: 改顶层 model_provider", () => {
    const before = 'model_provider = "axon2"\nmodel = "m1"\n';
    const r = setActiveProviderInTexts("codex", { config: before }, "axon");
    expect(r.changed).toBe(true);
    expect(r.texts.config).toContain('model_provider = "axon"');
    expect(r.texts.config).toContain('model = "m1"');
  });

  it("Reasonix: 改顶层 default_model", () => {
    const before = 'default_model = "axon2"\n';
    const r = setActiveProviderInTexts("reasonix", { config: before }, "axon");
    expect(r.texts.config).toContain('default_model = "axon"');
  });

  it("Pi: 只改 defaultProvider,保留 defaultModel", () => {
    const before = JSON.stringify({ defaultProvider: "axon2", defaultModel: "m1" }, null, 2);
    const r = setActiveProviderInTexts("pi", { settings: before }, "axon");
    const doc = JSON.parse(r.texts.settings) as { defaultProvider: string; defaultModel: string };
    expect(doc.defaultProvider).toBe("axon");
    expect(doc.defaultModel).toBe("m1");
  });

  it("OpenCode: 保留模型 id,只换 provider 前缀", () => {
    const before = JSON.stringify({ model: "axon2/gpt-6.2-sol" }, null, 2);
    const r = setActiveProviderInTexts("opencode", { config: before }, "axon");
    expect(JSON.parse(r.texts.config).model).toBe("axon/gpt-6.2-sol");
  });

  it("OpenCode: 没有默认模型时拒绝", () => {
    expect(() => setActiveProviderInTexts("opencode", { config: "{}" }, "axon")).toThrow(/默认模型/);
  });

  it("Hermes: 只改 model.provider", () => {
    const before = ["model:", "  provider: axon2", "  default: m1", ""].join("\n");
    const r = setActiveProviderInTexts("hermes", { config: before }, "axon");
    expect(r.texts.config).toContain("  provider: axon");
    expect(r.texts.config).toContain("  default: m1");
  });

  it("dsh: 只改 agent-default-model.provider", () => {
    const before = ["agent-default-model:", "  provider: axon2", "  model: m1", ""].join("\n");
    const r = setActiveProviderInTexts("dsh", { settings: before }, "axon");
    expect(r.texts.settings).toContain("  provider: axon");
    expect(r.texts.settings).toContain("  model: m1");
  });

  it("Grok / OMP / Buddy: 没有可安全切换的 active 选择器", () => {
    expect(() => setActiveProviderInTexts("grok", { config: "" }, "axon")).toThrow(/没有可安全切换/);
    expect(() => setActiveProviderInTexts("omp", { models: "" }, "axon")).toThrow(/没有可安全切换/);
    expect(() => setActiveProviderInTexts("workbuddy", { models: "" }, "axon")).toThrow(/没有可安全切换/);
  });
});
