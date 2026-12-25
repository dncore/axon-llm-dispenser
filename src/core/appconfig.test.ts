import { describe, expect, it } from "vitest";
import {
  applyProfile,
  blankProfile,
  cloneConfig,
  credentialKey,
  DEFAULT_CONFIG,
  DEFAULT_PROVIDER_NAME,
  effectiveChatgptBaseUrl,
  effectiveDisplayName,
  findDuplicateProfile,
  mergeProfileFields,
  migrateAppConfig,
  normCredentialUrl,
  rememberProvider,
  resolvedCodexBaseUrlSource,
  serializeAppConfig,
  uniqueProviderName,
} from "./appconfig";
import { BACKUP_KEEP_AUTO, isAutoBackupName, pickStaleAutoBackups } from "./backup";
import { contentHash } from "./util";

describe("migrateAppConfig", () => {
  it("更早的单套配置:顶层字段直接沿用,knownProviders 含默认名", () => {
    const cfg = migrateAppConfig({
      provider: "axon",
      displayName: "Axon",
      baseUrl: "https://gw.example/v1",
      apiKey: "sk-old",
      defaultModel: "deepseek-v4-pro",
      anthropicBaseUrl: "https://gw.example/api/anthropic",
      excludeDoubao: false,
      codexProxy: { enabled: false, port: 18000 },
      models: [{ id: "m1", ownedBy: "vendor" }],
    });
    expect(cfg.provider).toBe("axon");
    expect(cfg.baseUrl).toBe("https://gw.example/v1");
    expect(cfg.defaultModel).toBe("deepseek-v4-pro");
    expect(cfg.models).toEqual([{ id: "m1", ownedBy: "vendor" }]);
    expect(cfg.excludeDoubao).toBe(false);
    expect(cfg.codexProxy).toEqual({ enabled: false, port: 18000 });
    expect(cfg.codexAccount).toBe("custom"); // 默认自建网关
    expect(cfg.knownProviders).toContain(DEFAULT_PROVIDER_NAME);
  });

  it("多 profile 配置:逐条保留,顶层字段投影激活项,所有名字进 knownProviders", () => {
    const cfg = migrateAppConfig({
      profiles: [
        { id: "p1", provider: "axon", displayName: "Axon", baseUrl: "https://a.example/v1", apiKey: "k1", anthropicBaseUrl: "", defaultModel: "" },
        { id: "p2", provider: "gw-a", displayName: "gw-a", baseUrl: "https://b.example/v1", apiKey: "k2", anthropicBaseUrl: "", defaultModel: "gpt-6-luna", models: [{ id: "gpt-6-luna" }], codexListed: ["gpt-6-luna"], codexKnown: ["gpt-6-luna", "qwen3.8-flash"] },
        { id: "p3", provider: "gw-b", displayName: "gw-b", baseUrl: "https://c.example/v1", apiKey: "k3", anthropicBaseUrl: "", defaultModel: "" },
      ],
      activeProfileId: "p2",
      excludeDoubao: true,
      codexProxy: { enabled: true, port: 17321 },
    });
    // 三条 profile 全部保留,激活项字段投影到顶层
    expect(cfg.profiles).toHaveLength(3);
    expect(cfg.activeProfileId).toBe("p2");
    expect(cfg.provider).toBe("gw-a");
    expect(cfg.baseUrl).toBe("https://b.example/v1");
    expect(cfg.apiKey).toBe("k2");
    expect(cfg.defaultModel).toBe("gpt-6-luna");
    expect(cfg.models).toEqual([{ id: "gpt-6-luna" }]);
    expect(cfg.codexListed).toEqual(["gpt-6-luna"]);
    expect(cfg.codexKnown).toEqual(["gpt-6-luna", "qwen3.8-flash"]);
    // 非激活项原样保留
    expect(cfg.profiles.find((p) => p.id === "p1")?.baseUrl).toBe("https://a.example/v1");
    // 所有旧名字都记下:改名/删配置后仍能认出并清理自家产物
    expect(cfg.knownProviders).toEqual(expect.arrayContaining(["axon", "gw-a", "gw-b"]));
    expect(cfg.knownProviders).toContain(DEFAULT_PROVIDER_NAME);
  });

  it("激活项缺失时取第一个 profile;knownProviders 保留已记录的名字", () => {
    const cfg = migrateAppConfig({
      profiles: [{ id: "px", provider: "gw-a", displayName: "gw-a", baseUrl: "", apiKey: "", anthropicBaseUrl: "", defaultModel: "" }],
      activeProfileId: "不存在",
      knownProviders: ["old-name"],
    });
    expect(cfg.provider).toBe("gw-a");
    expect(cfg.knownProviders).toEqual(expect.arrayContaining(["gw-a", "old-name", DEFAULT_PROVIDER_NAME]));
  });

  it("空配置/坏数据 → 默认值", () => {
    for (const bad of [null, undefined, {}, { profiles: "x" }, 42]) {
      const cfg = migrateAppConfig(bad as unknown);
      expect(cfg.provider).toBe(DEFAULT_PROVIDER_NAME);
      expect(cfg.baseUrl).toBe("");
      expect(cfg.excludeDoubao).toBe(true);
      expect(cfg.codexProxy).toEqual({ enabled: true, port: 17321 });
      expect(cfg.codexAccount).toBe("custom");
      expect(cfg.displayName).toBe("");
      expect(cfg.chatgptBaseUrl).toBe("");
    }
  });

  it("codexAccount 只认 official,其余一律 custom", () => {
    expect(migrateAppConfig({ codexAccount: "official" }).codexAccount).toBe("official");
    expect(migrateAppConfig({ codexAccount: "OFFICIAL" }).codexAccount).toBe("custom");
    expect(migrateAppConfig({ codexAccount: "custom" }).codexAccount).toBe("custom");
  });

  it("ChatGPT 兼容端点与 Codex 端点来源按 profile 保留", () => {
    const cfg = migrateAppConfig({
      profiles: [
        {
          id: "p1",
          provider: "gw",
          displayName: "",
          baseUrl: "https://gw.example/v1",
          apiKey: "k",
          anthropicBaseUrl: "",
          chatgptBaseUrl: "https://gw.example/chatgpt",
          codexBaseUrlSource: "chatgpt",
        },
      ],
      activeProfileId: "p1",
    });
    expect(cfg.displayName).toBe("");
    expect(cfg.chatgptBaseUrl).toBe("https://gw.example/chatgpt");
    expect(cfg.codexBaseUrlSource).toBe("chatgpt");
    // 落盘再读回仍保留
    const out = serializeAppConfig(cfg);
    expect(out.chatgptBaseUrl).toBe("https://gw.example/chatgpt");
    expect(out.codexBaseUrlSource).toBe("chatgpt");
    const round = migrateAppConfig(out);
    expect(round.chatgptBaseUrl).toBe("https://gw.example/chatgpt");
    expect(round.codexBaseUrlSource).toBe("chatgpt");
  });

  it("空白 profile 的显示名默认留空,由 Provider 名继承", () => {
    const p = blankProfile();
    expect(p.displayName).toBe("");
    expect(p.chatgptBaseUrl).toBe("");
    expect(effectiveDisplayName(p)).toBe(DEFAULT_PROVIDER_NAME);
    expect(effectiveDisplayName({ provider: "gw-a", displayName: "  " })).toBe("gw-a");
    expect(effectiveDisplayName({ provider: "gw-a", displayName: "显示名" })).toBe("显示名");
  });

  it("ChatGPT 兼容端点未配置时与 Base URL 一致", () => {
    expect(effectiveChatgptBaseUrl({ baseUrl: "https://gw.example/v1", chatgptBaseUrl: "" })).toBe("https://gw.example/v1");
    expect(effectiveChatgptBaseUrl({ baseUrl: "https://gw.example/v1", chatgptBaseUrl: " https://chatgpt.example/v1 " })).toBe("https://chatgpt.example/v1");
  });

  it("Codex 端点来源:兼容端点有值默认用;无值或显式选 base 时用 Base URL", () => {
    expect(resolvedCodexBaseUrlSource({ baseUrl: "https://gw/v1", chatgptBaseUrl: "" })).toBe("base");
    expect(resolvedCodexBaseUrlSource({ baseUrl: "https://gw/v1", chatgptBaseUrl: "https://cgpt/v1" })).toBe("chatgpt");
    expect(resolvedCodexBaseUrlSource({ baseUrl: "https://gw/v1", chatgptBaseUrl: "https://cgpt/v1", codexBaseUrlSource: "base" })).toBe("base");
    expect(resolvedCodexBaseUrlSource({ baseUrl: "https://gw/v1", chatgptBaseUrl: "", codexBaseUrlSource: "chatgpt" })).toBe("base");
  });
});

describe("serializeAppConfig", () => {
  it("落盘含 profiles 与顶层激活视图,且 provider 名自动进 knownProviders", () => {
    const cfg = migrateAppConfig({ provider: "新网关", baseUrl: "https://gw/v1", apiKey: "k", knownProviders: ["axon"] });
    const out = serializeAppConfig(cfg);
    expect(out.provider).toBe("新网关");
    expect(out.knownProviders).toEqual(["axon", "新网关"]);
    expect(out.codexAccount).toBe("custom");
    expect(Array.isArray(out.profiles)).toBe(true);
    expect((out.profiles as unknown[]).length).toBe(1);
    expect(typeof out.activeProfileId).toBe("string");
    expect(out).not.toHaveProperty("codexListed"); // 空记忆不落盘
    // 落盘 → 再读回:等价(除 provider 名已记入 known)
    const round = migrateAppConfig(out);
    expect(round.baseUrl).toBe("https://gw/v1");
    expect(round.knownProviders).toEqual(["axon", "新网关"]);
    expect(round.activeProfileId).toBe(cfg.activeProfileId);
  });

  it("空字符串 provider 名不写进 knownProviders", () => {
    const cfg = { ...migrateAppConfig({}), provider: "", knownProviders: [] };
    const out = serializeAppConfig(cfg);
    expect(out.knownProviders).toEqual([]);
    expect(out.provider).toBe("");
  });
});

describe("模型勾选与侧边栏宽度(selectedModels / modelsPaneWidth)", () => {
  it("selectedModels 为空数组也要保留(全不选 ≠ 未设置)", () => {
    const cfg = migrateAppConfig({ provider: "axon", baseUrl: "https://gw/v1", apiKey: "k", selectedModels: [] });
    expect(cfg.selectedModels).toEqual([]);
    const out = serializeAppConfig(cfg);
    expect(out.selectedModels).toEqual([]);
    expect(migrateAppConfig(out).selectedModels).toEqual([]);
    // 未设置时保持 undefined(= 全选语义)
    expect(migrateAppConfig({ provider: "axon" }).selectedModels).toBeUndefined();
  });

  it("selectedModels 跟着 profile 切换,modelsPaneWidth 落在顶层", () => {
    const cfg = migrateAppConfig({
      profiles: [
        { id: "p1", provider: "a", baseUrl: "https://a/v1", apiKey: "k1", selectedModels: ["m1"], models: [{ id: "m1" }, { id: "m2" }] },
        { id: "p2", provider: "b", baseUrl: "https://b/v1", apiKey: "k2", selectedModels: ["m2"] },
      ],
      activeProfileId: "p1",
      modelsPaneWidth: 520,
    });
    expect(cfg.selectedModels).toEqual(["m1"]);
    expect(cfg.modelsPaneWidth).toBe(520);
    const out = serializeAppConfig(cfg);
    expect(out.modelsPaneWidth).toBe(520);
    expect((out.profiles as Array<Record<string, unknown>>)[0].selectedModels).toEqual(["m1"]);
    const switched = applyProfile(cfg, "p2");
    expect(switched.selectedModels).toEqual(["m2"]);
    expect(switched.models).toBeUndefined();
  });
});

describe("门户地址(portalUrl)", () => {
  it("portalUrl 是全局设置:落盘/回读一致", () => {
    const cfg = migrateAppConfig({ provider: "axon", baseUrl: "https://gw/v1", apiKey: "k", portalUrl: " https://portal.example " });
    expect(cfg.portalUrl).toBe("https://portal.example");
    const out = serializeAppConfig(cfg);
    expect(out.portalUrl).toBe("https://portal.example");
    expect(migrateAppConfig(out).portalUrl).toBe("https://portal.example");
    expect(migrateAppConfig({ provider: "axon" }).portalUrl).toBeUndefined();
  });
});

describe("rememberProvider", () => {
  it("只增不减且去重(改名后旧名保留)", () => {
    let cfg = migrateAppConfig({});
    cfg = rememberProvider(cfg, "gw-a");
    cfg = rememberProvider(cfg, "gw-b");
    cfg = rememberProvider(cfg, "gw-a");
    expect(cfg.knownProviders).toEqual([DEFAULT_PROVIDER_NAME, "gw-a", "gw-b"]);
    // 未显式传名时用当前 provider
    const next = rememberProvider({ ...cfg, provider: "gw-c" });
    expect(next.knownProviders).toContain("gw-c");
    // 空名忽略
    expect(rememberProvider(cfg, "  ").knownProviders).toEqual(cfg.knownProviders);
  });
});

describe("cloneConfig", () => {
  it("深拷贝:改副本不影响原配置(默认配置是模块级单例)", () => {
    const cfg = cloneConfig({ ...DEFAULT_CONFIG, models: [{ id: "m1" }], codexListed: ["m1"], knownProviders: ["axon"] });
    cfg.models![0].id = "changed";
    cfg.codexListed!.push("m2");
    cfg.knownProviders.push("other");
    expect(DEFAULT_CONFIG.models).toBeUndefined();
    expect(cfg.codexListed).toEqual(["m1", "m2"]);
    expect(cfg.knownProviders).toEqual(["axon", "other"]);
  });
});

describe("备份分类与清理(自动备份轮转,手动重命名不动)", () => {
  it("识别自动备份名(现行时间戳 / 还原前快照 / 旧版带短横线)", () => {
    expect(isAutoBackupName("config.toml", "config.toml.bak-20260827015755")).toBe(true);
    expect(isAutoBackupName("config.toml", "config.toml.bak-20260810-172613")).toBe(true);
    expect(isAutoBackupName("models.json", "models.json.bak-pre-restore-20260827015755")).toBe(true);
    // 手动重命名 / 其它文件 / 非备份名:不参与自动清理
    expect(isAutoBackupName("config.toml", "config.toml.bak-mcp-disable")).toBe(false);
    expect(isAutoBackupName("config.toml", "config.toml.bak")).toBe(false);
    expect(isAutoBackupName("config.toml", "models.json.bak-20260827015755")).toBe(false);
    expect(isAutoBackupName("config.toml", "config.toml.20260827015755")).toBe(false);
  });

  it("按时间保留最近 N 个,返回更早的自动备份;手动命名的不在清单里", () => {
    const files = [
      { name: "config.toml.bak-manual", mtimeMs: 1 },
      ...Array.from({ length: BACKUP_KEEP_AUTO + 3 }, (_, i) => ({
        name: `config.toml.bak-2026082701${String(i).padStart(2, "0")}00`,
        mtimeMs: 1000 + i,
      })),
    ];
    const stale = pickStaleAutoBackups(files, "config.toml");
    expect(stale).toHaveLength(3);
    expect(stale.map((f) => f.mtimeMs).sort((a, b) => a - b)).toEqual([1000, 1001, 1002]);
    expect(stale.some((f) => f.name === "config.toml.bak-manual")).toBe(false);
    expect(pickStaleAutoBackups(files.slice(1, 5), "config.toml")).toEqual([]);
  });
});

describe("contentHash(写入指纹)", () => {
  it("同内容同指纹,差一个字符即不同;UTF-8 中文稳定", () => {
    expect(contentHash("a = 1\n")).toBe(contentHash("a = 1\n"));
    expect(contentHash("a = 1\n")).not.toBe(contentHash("a = 2\n"));
    expect(contentHash("中文配置")).toBe(contentHash("中文配置"));
    expect(contentHash("")).toBe(contentHash(""));
    expect(contentHash("中文配置")).not.toBe(contentHash("中文配罟"));
  });
});


describe("配置去重(同 baseUrl + 同 apiKey)", () => {
  const prof = (id: string, provider: string, displayName: string, baseUrl: string, apiKey: string) => ({
    ...blankProfile(),
    id,
    provider,
    displayName,
    baseUrl,
    apiKey,
  });

  it("normCredentialUrl 忽略末尾斜杠与主机大小写", () => {
    expect(normCredentialUrl(" https://GW.example/v1/ ")).toBe("https://gw.example/v1");
    expect(credentialKey({ baseUrl: "https://gw.example/v1/", apiKey: " K " })).toBe(credentialKey({ baseUrl: "https://gw.example/v1", apiKey: "K" }));
    expect(credentialKey({ baseUrl: "", apiKey: "K" })).toBe("");
    expect(credentialKey({ baseUrl: "https://gw.example/v1", apiKey: "" })).toBe("");
  });

  it("findDuplicateProfile:只看 baseUrl+apiKey,provider 名与显示名不同也算重复;排除自己", () => {
    const profiles = [
      prof("p1", "axon", "主网关", "https://gw.example/v1", "K"),
      prof("p2", "gw2", "另一套", "https://gw2.example/v1", "K2"),
    ];
    expect(findDuplicateProfile(profiles, { baseUrl: "https://gw.example/v1/", apiKey: "K", id: "p-new" })?.id).toBe("p1");
    expect(findDuplicateProfile(profiles, { baseUrl: "https://gw.example/v1", apiKey: "K", id: "p1" })).toBeUndefined(); // 自己不算重复
    expect(findDuplicateProfile(profiles, { baseUrl: "https://gw.example/v1", apiKey: "K" }, "p1")).toBeUndefined();
    // 同 URL 不同 Key / 同 Key 不同 URL 都不算重复
    expect(findDuplicateProfile(profiles, { baseUrl: "https://gw.example/v1", apiKey: "OTHER" })).toBeUndefined();
    expect(findDuplicateProfile(profiles, { baseUrl: "https://new.example/v1", apiKey: "K" })).toBeUndefined();
  });

  it("mergeProfileFields:保留 keep 的身份,补全缺失的端点/模型字段", () => {
    const keep = { ...prof("p1", "axon", "主网关", "https://gw.example/v1", "K"), anthropicBaseUrl: "" };
    const from = { ...prof("p2", "other", "别的", "https://gw.example/v1", "K"), anthropicBaseUrl: "https://gw.example/api/anthropic", chatgptBaseUrl: "https://gw.example/v1", defaultModel: "m1" };
    const merged = mergeProfileFields(keep, from);
    expect(merged.id).toBe("p1");
    expect(merged.provider).toBe("axon");
    expect(merged.displayName).toBe("主网关");
    expect(merged.anthropicBaseUrl).toBe("https://gw.example/api/anthropic");
    expect(merged.chatgptBaseUrl).toBe("https://gw.example/v1");
    expect(merged.defaultModel).toBe("m1");
  });

  it("uniqueProviderName:重名追加 -2/-3", () => {
    const profiles = [prof("p1", "gw", "", "https://a/v1", "k"), prof("p2", "gw-2", "", "https://b/v1", "k")];
    expect(uniqueProviderName(profiles, "gw")).toBe("gw-3");
    expect(uniqueProviderName(profiles, "gw2")).toBe("gw2");
    expect(uniqueProviderName(profiles, "")).toBe("axon");
    expect(uniqueProviderName(profiles, "gw", "p1")).toBe("gw");
  });
});
