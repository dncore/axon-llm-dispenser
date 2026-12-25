// UI 冒烟测试用的 Tauri IPC 模拟层(由 run.mjs 注入到构建产物页面,运行在无头浏览器里)。
// 把 __TAURI_INTERNALS__.invoke 实现为内存文件系统 + 固定返回,便于在真实 DOM 上跑交互断言。
(() => {
  // 固定的假网关模型列表(含 1 个 doubao,用于验证「过滤 Doubao」开关生效)
  const GATEWAY_MODELS = [
    "deepseek-v4-flash", "deepseek-v4-pro", "glm-5.3", "glm-5.3-flash", "kimi-k3",
    "qwen3.8-max", "gemini-3.7-flash", "claude-sonnet-5", "grok-4.6", "hy3",
    "hy4", "step-3.7-flash", "MiniMax-M3", "MiMo-V2.5", "qwen3.7-plus",
    "doubao-pro",
  ];

  const entry = (slug, visibility, prefix) => ({
    base_instructions: "",
    context_window: 1000000,
    description: `${prefix}: ${slug} — openai-compatible gateway`,
    display_name: slug,
    experimental_supported_tools: [],
    max_context_window: 1000000,
    priority: 20,
    shell_type: "shell_command",
    slug,
    support_verbosity: false,
    supported_in_api: true,
    supported_reasoning_levels: [{ effort: "low", description: "Low" }],
    supports_images: false,
    supports_parallel_tool_calls: true,
    supports_reasoning_summaries: false,
    supports_tools: true,
    truncation_policy: { limit: 1000000, mode: "tokens" },
    use_responses_lite: false,
    visibility,
  });

  // 既有目录:12 条(10 可见 + 2 隐藏);另有 3 个网关模型不在目录里(算"新增")。
  // 描述前缀故意混用(模拟 provider 改名/其它工具写入的旧条目)。
  const VISIBLE = ["glm-5.3", "deepseek-v4-flash", "kimi-k3", "qwen3.8-max", "gemini-3.7-flash",
    "claude-sonnet-5", "grok-4.6", "deepseek-v4-pro", "hy3", "step-3.7-flash"];
  const HIDDEN = ["hy4", "MiMo-V2.5"];
  // 旧 provider("gw-b",配置里已删)留下的残留:死模型条目(应被清理)+ 在售模型条目(应保留)
  const ORPHAN_DEAD = ["legacy-gw-model"];
  const ORPHAN_LIVE = ["qwen3.7-plus"];
  const CATALOG = JSON.stringify({
    models: [
      ...VISIBLE.map((s, i) => entry(s, "list", i % 2 ? "axon" : "legacy tool")),
      ...HIDDEN.map((s) => entry(s, "hide", "axon")),
      ...ORPHAN_DEAD.map((s) => entry(s, "list", "gw-b proxy")),
      ...ORPHAN_LIVE.map((s) => entry(s, "list", "gw-b proxy")),
    ],
  }, null, 2) + "\n";
  // 两套网关配置:测试网关 A(当前激活,已写入 codex/claude)+ 测试网关 B(带自己的 Codex 可见模型记忆)
  const P2_LISTED = ["deepseek-v4-flash", "deepseek-v4-pro", "glm-5.3", "kimi-k3", "qwen3.8-max", "gemini-3.7-flash", "claude-sonnet-5", "grok-4.6"];
  const P2_KNOWN = GATEWAY_MODELS.filter((id) => id !== "doubao-pro").concat(["grok-5"]); // 含脚本后加的 grok-5:切换时不触发「超上限挑选」
  const CONFIG = JSON.stringify({
    activeProfileId: "p1",
    excludeDoubao: true,
    logView: "raw", // 冒烟默认「原始」:既有断言直接看原文;视图切换在第 12 段单独测
    codexProxy: { enabled: true, port: 17321 },
    profiles: [
      {
        id: "p1", provider: "axon", displayName: "测试网关 A", baseUrl: "https://gw.example/v1", apiKey: "sk-test",
        anthropicBaseUrl: "", defaultModel: "", models: GATEWAY_MODELS.map((id) => ({ id })),
      },
      {
        id: "p2", provider: "axon", displayName: "测试网关 B", baseUrl: "https://gw2.example/v1", apiKey: "sk-backup",
        anthropicBaseUrl: "", defaultModel: "", codexListed: P2_LISTED, codexKnown: P2_KNOWN,
      },
    ],
  }, null, 2) + "\n";
  // 旧网关写下的 model 已不在网关模型列表里:配置时应改写为默认模型(切换 provider 时 model 跟随)
  const CODEX_TOML = 'model_provider = "axon"\nmodel = "gw-a-only-model"\n\n[model_providers.axon]\nbase_url = "http://localhost:17321/api/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nexperimental_bearer_token = "sk-test"\n\n[model_providers.gw-b]\nname = "gw-b"\nbase_url = "https://old.example/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nexperimental_bearer_token = "sk-old"\n';
  const CLAUDE_SETTINGS = JSON.stringify({
    env: { ANTHROPIC_BASE_URL: "https://gw.example/api/anthropic", ANTHROPIC_AUTH_TOKEN: "sk-test", ANTHROPIC_MODEL: "deepseek-v4-flash[1m]" },
    permissions: { allow: ["Bash(ls:*)"] },
  }, null, 2) + "\n";

  const initialFs = () => ({
    "/mock/home/.config/axon/config.json": CONFIG,
    "/mock/home/.codex/config.toml": CODEX_TOML,
    // pi-agent-dispenser 的自定义网关:provider 名与 app 不同,但 baseUrl/apiKey 与当前连接一致
    "/mock/home/.pi/agent/custom-providers.json": JSON.stringify({
      version: 1,
      provider: {
        name: "gw-b",
        displayName: "gw-b",
        baseUrl: "https://gw.example/v1",
        apiKey: "sk-test",
        anthropicBaseUrl: "",
        defaultModel: "deepseek-v4-flash",
        codexModels: [],
      },
    }, null, 2) + "\n",
    "/mock/home/.codex/models.json": CATALOG,
    "/mock/home/.codex/auth.json": JSON.stringify({ tokens: { id_token: "mock" } }, null, 2) + "\n",
    "/mock/home/.claude/settings.json": CLAUDE_SETTINGS,
  });

  const state = { fs: initialFs(), writes: [], calls: [], desktopClients: [], restarts: [] };
  window.__MOCK__ = state;
  window.__MOCK__.gatewayModels = GATEWAY_MODELS;
  /** 写入过 .bak-* 备份的次数(断言「内容同上次本 app 写入时不重复备份」)。 */
  window.__MOCK__.backupWrites = () => state.writes.filter((w) => w.path.includes(".bak-")).length;
  window.__MOCK__.seedVisible = VISIBLE;
  window.__MOCK__.seedHidden = HIDDEN;
  window.__MOCK__.seedOrphanDead = ORPHAN_DEAD;
  window.__MOCK__.seedOrphanLive = ORPHAN_LIVE;

  let cbId = 1;
  const callbacks = {};
  const handlers = {
    read_file: (a) => {
      if (!(a.path in state.fs)) throw new Error(`mock: no such file ${a.path}`);
      return state.fs[a.path];
    },
    write_file: (a) => {
      state.fs[a.path] = a.content;
      state.writes.push({ path: a.path, content: a.content, mode: a.mode ?? null, t: Date.now() });
      return null;
    },
    chmod: () => null,
    rename_file: (a) => { state.fs[a.to] = state.fs[a.from]; delete state.fs[a.from]; return null; },
    delete_file: (a) => { delete state.fs[a.path]; return null; },
    validate_config: () => null,
    exists: (a) => a.path in state.fs,
    // 目录列表:按内存文件系统的同目录项返回;mtime 由备份名里的时间戳推导(清理保留最近 N 个要用)
    read_dir: (a) => {
      const prefix = a.path.endsWith("/") ? a.path : `${a.path}/`;
      return Object.keys(state.fs)
        .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
        .map((p) => {
          const name = p.slice(prefix.length);
          const m = /(\d{8})-?(\d{6})/.exec(name);
          return { name, isFile: true, size: (state.fs[p] ?? "").length, mtimeMs: m ? Number(m[1] + m[2]) : Date.now() };
        });
    },
    mkdir: () => null,
    detect_cli: () => null,
    detect_cli_in: () => null,
    agent_check: () => [],
    // 「AI 应用门户」:扫码登录 → 返回 Mock API Key;价格返回三条(其余模型继续用 canonical 参考价)
    portal_login: () => {
      state.portalLoginCalls = (state.portalLoginCalls || 0) + 1;
      return { apiKey: "user_portal_mock_key_0001", portal: "https://portal.example", hasSession: true };
    },
    portal_key: () => state.portalKeyResult || null,
    portal_pricing: () => ({
      ok: true,
      cached: false,
      source: "/api/tops/models",
      models: {
        "deepseek-v4-flash": { input: 1, output: 2 },
        "glm-5.3": { input: 6, output: 22 },
        "kimi-k3": { input: 4, output: 21 },
      },
    }),
    portal_logout: () => null,
    portal_status: () => ({ hasSession: false }),
    agent_update: () => null,
    agent_install: () => null,
    pi_extensions_update: () => null,
    // 内置 MCP 搜索服务:配置 command 指向该可执行文件,由 --mcp-search 子命令启动
    self_exe_path: () => "/mock/Axon.app/Contents/MacOS/Axon",
    probe_tools_endpoint: (a) => ({ ok: true, status: 200, message: "", sample: `mock ${a.base}` }),
    probe_images_endpoint: () => ({ ok: true, status: 405, message: "路由存在,生成走 POST", sample: null }),
    fetch_models: () => {
      state.fetchModelsCalls = (state.fetchModelsCalls || 0) + 1;
      // 归属方默认全一致(mock);个别用例可用 __MOCK__.modelOwners 覆盖某几项测多归属方布局
      return GATEWAY_MODELS.map((id) => ({ id, ownedBy: (state.modelOwners && state.modelOwners[id]) || "mock" }));
    },
    list_desktop_clients: () => state.desktopClients,
    restart_desktop_clients: () => {
      const before = state.desktopClients.map((c) => ({ ...c }));
      const names = [...new Set(before.map((c) => c.name))];
      state.restarts.push({ before });
      return { restarted: names, failed: [], runningBefore: before, runningAfter: before };
    },
    proxy_start: (a) => ({ port: a.port, pid: 4242, upstream: a.upstreamBaseUrl, pattern: a.convertPattern, codexHost: "localhost", modelsJsonPath: a.modelsJsonPath }),
    proxy_status: () => ({ running: false }),
    proxy_stop: () => null,
    claude_proxy_start: (a) => ({ port: a.port, pid: 4343, upstream: a.upstreamBaseUrl, host: "localhost", settingsPath: a.settingsPath }),
    claude_proxy_status: () => ({ running: false }),
    claude_proxy_stop: () => null,
    debug_start: (a) => ({ running: true, port: a.port ?? 17324, url: `http://127.0.0.1:${a.port ?? 17324}` }),
    debug_stop: () => ({ running: false }),
    debug_status: () => ({ running: false }),
    debug_push_log: () => null,
    debug_push_agents: () => null,
    debug_poll_commands: () => [],
    debug_post_result: () => null,
    open_url: () => null,
    app_version: () => "0.0.0-smoke",
    check_update: () => ({ current: "0.0.0-smoke", latest: "0.0.0-smoke", url: "", updateAvailable: false }),
    update_macos: () => null,
    home_dir: () => "/mock/home",
    config_dir: () => "/mock/home/.config/axon",
    path_join: (a) => a.parts.filter((p) => p !== "").join("/"),
    "plugin:autostart|is_enabled": () => false,
    "plugin:autostart|enable": () => null,
    "plugin:autostart|disable": () => null,
    "plugin:event|listen": () => cbId,
    "plugin:event|unlisten": () => null,
    "plugin:event|emit": () => null,
  };

  window.__TAURI_INTERNALS__ = {
    callbacks,
    transformCallback(cb) { const id = cbId++; callbacks[id] = cb; return id; },
    unregisterCallback(id) { delete callbacks[id]; },
    runCallback(id, data) { if (callbacks[id]) callbacks[id](data); },
    convertFileSrc: (p) => p,
    metadata: { currentWebview: { label: "main" }, currentWindow: { label: "main" } },
    invoke: async (cmd, args = {}) => {
      state.calls.push(cmd);
      if (cmd in handlers) return handlers[cmd](args);
      console.warn("[ui-smoke] unhandled command:", cmd, args);
      return null;
    },
  };
})();
