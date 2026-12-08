import { describe, expect, it } from "vitest";
import {
  modelsFromBuddyModels,
  modelsFromClaudeSettings,
  modelsFromCodexCatalog,
  modelsFromDshConfig,
  modelsFromGrokConfig,
  modelsFromOpenCodeConfig,
  modelsFromPiModels,
  modelsFromReasonixConfig,
  modelsFromYamlProvider,
} from "./agent-models";

describe("Agent 已配置模型提取", () => {
  it("Claude:角色模型去后缀并按角色合并", () => {
    const text = JSON.stringify({
      env: {
        ANTHROPIC_MODEL: "glm-5.3[1m]",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.3[1m]",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek-v4-flash[200k]",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-v4-flash",
        CLAUDE_CODE_SUBAGENT_MODEL: "kimi-k3",
      },
    });
    expect(modelsFromClaudeSettings(text)).toEqual([
      { id: "glm-5.3", note: "主模型/Opus" },
      { id: "deepseek-v4-flash", note: "Sonnet/Haiku" },
      { id: "kimi-k3", note: "子代理" },
    ]);
  });

  it("Codex:只列正在生效的条目(visibility=hide 不展示)", () => {
    const text = JSON.stringify({ models: [{ slug: "glm-5.3" }, { slug: "kimi-k3", visibility: "list" }, { slug: "old", visibility: "hide" }] });
    expect(modelsFromCodexCatalog(text)).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
  });

  it("Pi / OpenCode:按 provider 取模型", () => {
    const pi = JSON.stringify({ providers: { axon: { models: [{ id: "glm-5.3" }, { id: "kimi-k3" }] }, other: { models: [{ id: "x" }] } } });
    expect(modelsFromPiModels(pi, "axon")).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
    const oc = JSON.stringify({ provider: { axon: { models: { "glm-5.3": {}, "kimi-k3": {} } } } });
    expect(modelsFromOpenCodeConfig(oc, "axon")).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
  });

  it("WorkBuddy/CodeBuddy:只取本 vendor 的条目(裸数组与信封都支持)", () => {
    const arr = JSON.stringify([{ id: "glm-5.3", vendor: "axon" }, { id: "kimi-k3", vendor: "other" }]);
    expect(modelsFromBuddyModels(arr, "axon")).toEqual([{ id: "glm-5.3" }]);
    const env = JSON.stringify({ models: [{ id: "glm-5.3", vendor: "axon" }] });
    expect(modelsFromBuddyModels(env, "axon")).toEqual([{ id: "glm-5.3" }]);
  });

  it("Reasonix:[[providers]] 里 name 匹配的 models 数组", () => {
    const text = '[[providers]]\nname = "other"\nmodels = ["x"]\n\n[[providers]]\nname = "axon"\nmodels = ["glm-5.3", "kimi-k3"]\n';
    expect(modelsFromReasonixConfig(text, "axon")).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
  });

  it("Grok:[model.<id>] 块且 model_provider 指向本工具", () => {
    const text = '[model."glm-5.3"]\nmodel_provider = "axon"\n\n[model.kimi-k3]\nmodel_provider = "official"\n';
    expect(modelsFromGrokConfig(text, "axon")).toEqual([{ id: "glm-5.3" }]);
  });

  it("dsh/omp:YAML 的 - id 列表", () => {
    const dsh = [
      "llm-pi-ai:",
      "  providers:",
      "    axon:",
      "      baseURL: https://gw.example/v1",
      "      models:",
      "        - id: glm-5.3",
      "          name: GLM",
      "        - id: kimi-k3",
      "    other:",
      "      models:",
      "        - id: x",
      "",
    ].join("\n");
    expect(modelsFromYamlProvider(dsh, ["llm-pi-ai", "providers", "axon"])).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
    const omp = ["providers:", "  axon:", "    models:", "      - id: glm-5.3", "  other:", "    models:", "      - id: y", ""].join("\n");
    expect(modelsFromYamlProvider(omp, ["providers", "axon"])).toEqual([{ id: "glm-5.3" }]);
  });

  it("dsh:旧版 settings.yaml 与 cordis.patch.yml 都取 config.providers.<name>.models", () => {
    const legacy = [
      "llm-pi-ai:",
      "  providers:",
      "    axon:",
      "      models:",
      "        - id: glm-5.3",
      "",
    ].join("\n");
    expect(modelsFromDshConfig(legacy, "axon")).toEqual([{ id: "glm-5.3" }]);
    // 与真实 cordis.patch.yml 一致:序列项与 models: 同缩进(YAML 允许)
    const cordis = [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      axon:",
      "        baseURL: https://gw.example/v1",
      "        models:",
      "        - id: glm-5.3",
      "          name: GLM",
      "        - id: kimi-k3",
      "      other:",
      "        models:",
      "        - id: x",
      "",
    ].join("\n");
    expect(modelsFromDshConfig(cordis, "axon")).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
  });

  it("Hermes:models 下以模型 id 为键", () => {
    const text = [
      "providers:",
      "  axon:",
      "    base_url: https://gw.example/v1",
      "    models:",
      "      glm-5.3:",
      "        context_length: 200000",
      "      kimi-k3:",
      "        context_length: 128000",
      "model:",
      "  provider: axon",
      "",
    ].join("\n");
    expect(modelsFromYamlProvider(text, ["providers", "axon"])).toEqual([{ id: "glm-5.3" }, { id: "kimi-k3" }]);
  });
});
