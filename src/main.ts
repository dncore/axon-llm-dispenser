// axon-llm-dispenser 前端入口:连接设置 + 工具接入 + 鉴权 + 状态。

import "./styles.css";
import * as bridge from "./bridge";
import * as appcfg from "./core/appconfig";
import * as flows from "./flows";
import { AGENT_CLIS } from "./core/agents";
import { AGENT_LOGOS } from "./agent-icons";
import { BACKUP_KEEP_AUTO } from "./core/backup";
import { CLAUDE_PROXY_DEFAULT_PORT, claudeModelSuffix } from "./core/claude";
import { buildResolvedModels, gatewayThinkingDisabled, isKnownModel, resolveModelMeta, type ResolvedModel } from "./core/models";
import { CODX_MAX_LISTED_MODELS, CODX_PROXY_CONVERT_PATTERN, CODX_PROXY_DEFAULT_PORT } from "./core/codex";
import { maskToken, parseJsonc } from "./core/util";
import { MCP_DEEPSEEK_SERVER, MCP_IMAGE_SERVER } from "./core/mcp";
import { BRAND } from "./core/brand";
import { humanizeBlock } from "./core/log-text";
import { parse as parseToml } from "smol-toml";
import { parseDocument as parseYamlDocument } from "yaml";
import type { AgentInventory, ProviderEntry } from "./core/provider-inventory";
import type { AgentModel } from "./core/agent-models";
import { fallbackAutostartChecked } from "./core/autostart";
import { candidateToProfile, collectImportCandidates, findDuplicateProfileForCandidate, mergeCandidateIntoProfile } from "./core/profile-import";
// 开机自启(macOS LaunchAgent / Windows 注册表),状态由系统侧查询,不入 AppConfig。
import { enable as autostartEnable, disable as autostartDisable, isEnabled as autostartIsEnabled } from "@tauri-apps/plugin-autostart";


type El = HTMLElement;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, children: (Node | string)[] = []): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

// ---------------------------------------------------------------------------
// 状态与引用
// ---------------------------------------------------------------------------

const $ = (id: string): El => document.getElementById(id)!;

type ModelRow = { id: string; ownedBy?: string };
let modelRows: ModelRow[] = [];
/** 左侧模型列表的搜索词(按 id / ownedBy 过滤;空串 = 不过滤)。 */
let modelSearchQuery = "";

// 左侧模型列表的「按 Agent 聚焦」状态(点击右侧 Agent 行进入,点空白或重新拉取还原)
type FocusedAgent = { tool: string; name: string };
type AgentConfigCheck = Awaited<ReturnType<typeof flows.detectAgentConfig>>;
let focusedAgent: FocusedAgent | null = null;
let focusedModels: AgentModel[] = []; // 从配置读到的原始条目(取 note、判断是否改动)
/** 门户模型价格(输入/输出 每 1M tokens,来自「AI 应用门户」);有则优先于 canonical 参考价。 */
let portalPricing: Record<string, { input: number; output: number }> | null = null;
let focusedDraft: string[] = []; // 编辑草稿:增删改后点「保存」才写盘
let focusedEditable = false;
let focusedReason = "";
let focusedLoading = false;
let focusedSaving = false;
let focusedStatusLines: string[] | null = null;
let focusedStatusCheck: AgentConfigCheck | null = null;
let focusedStatusLoading = false;
let focusedStatusError = "";
let focusedEditing: { index: number; value: string } | null = null;
let focusToken = 0;

// 多 Provider:顶层字段始终是「当前激活 profile」的视图(见 core/appconfig.ts)
let config: bridge.AppConfig = appcfg.cloneConfig(bridge.DEFAULT_CONFIG);
let restartPromptOpen = false;

// ---------------------------------------------------------------------------
// 输出面板
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 日志面板:普通(翻译成人话)/ 原始(技术日志)双视图
// 历史保留在内存里,切换视图时整体重渲染;规则表见 core/log-text.ts。
// ---------------------------------------------------------------------------

type LogEntry = { kind: "info" | "error"; lines: string[] };
const logEntries: LogEntry[] = [];
const LOG_ENTRY_MAX = 300;
let logHome = ""; // 启动后从 homeDir 补上,用于把 /Users/xxx 缩成 ~

function renderLogEntry(entry: LogEntry): El | null {
  if (config.logView === "raw") {
    const block = h("div", { class: `log-block log-${entry.kind}` });
    for (const line of entry.lines) block.append(h("div", {}, [line]));
    return block;
  }
  const human = humanizeBlock(entry.kind, entry.lines, { home: logHome });
  if (human.items.length === 0 && !human.title) return null; // 纯噪音块:普通视图不显示
  const block = h("div", { class: `log-block log-normal tone-${human.tone}` });
  if (human.title) block.append(h("div", { class: "log-normal-title" }, [human.title]));
  if (human.items.length > 0) {
    const ul = h("ul", { class: "log-normal-items" });
    for (const item of human.items) ul.append(h("li", {}, [item]));
    block.append(ul);
  }
  return block;
}

function syncLogViewButtons(): void {
  const view = config.logView === "raw" ? "raw" : "normal";
  document.querySelectorAll<HTMLElement>("#log-view .log-view-btn").forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
}

/** 整体重渲染(切换视图 / 超上限 / 启动恢复)。 */
function renderLogAll(): void {
  const out = $("output");
  if (!out) return;
  out.classList.toggle("raw", config.logView === "raw");
  out.replaceChildren();
  if (logEntries.length === 0) {
    out.append(h("div", { class: "log-empty" }, ["操作过程与结果会显示在这里"]));
  } else {
    for (const entry of logEntries) {
      const el = renderLogEntry(entry);
      if (el) out.append(el);
    }
  }
  out.scrollTop = 0;
  syncLogViewButtons();
}

function log(lines: string[], kind: "info" | "error" = "info"): void {
  const entry: LogEntry = { kind, lines };
  logEntries.unshift(entry);
  const out = $("output");
  out.querySelector(".log-empty")?.remove(); // 有日志后隐藏空提示
  const el = renderLogEntry(entry);
  if (el) out.prepend(el);
  if (logEntries.length > LOG_ENTRY_MAX) {
    logEntries.pop();
    renderLogAll(); // 仅在裁剪时整体重排;平时增量插入
  }
  out.scrollTop = 0;
  if (debugOn) void bridge.debugPushLog(lines).catch(() => {});
}

/** 切换日志视图并落盘(长期记忆)。 */
async function setLogView(view: "normal" | "raw"): Promise<void> {
  if ((config.logView ?? "normal") === view) return;
  config.logView = view;
  renderLogAll();
  await persistConfig().catch(() => {});
}

function notify(msg: string, kind: "info" | "error" = "info"): void {
  log([msg], kind);
  showToast(msg, kind);
}

/** 写配置类操作的结果提示:关键结果用 toast,详细过程行进「运行日志」弹窗。 */
function notifyApplied(label: string, r: { changes: string[] }): void {
  notify(r.changes.length > 0 ? `${label}: 已写入配置` : `${label}: 配置无变化`, "info");
}

/** 顶部 banner toast:成功(绿)/失败(红),自动消失。 */
function showToast(msg: string, kind: "info" | "error"): void {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const toast = h("div", { class: `toast ${kind === "error" ? "toast-error" : "toast-success"}` }, [msg]);
  container.append(toast);
  requestAnimationFrame(() => toast.classList.add("show"));
  window.setTimeout(() => {
    toast.classList.remove("show");
    window.setTimeout(() => toast.remove(), 250);
  }, 3600);
}

// ---------------------------------------------------------------------------
// 构建 UI
// ---------------------------------------------------------------------------

function build(): void {
  const root = $("app");

  // 连接表单常驻 DOM(id 供测试/脚本引用),但默认藏在 hidden host 里;
  // 打开「连接管理」时移入弹层,关闭时移回——主界面不再常驻一张表单。
  const connPanel = h("div", { class: "conn-panel", id: "conn-panel" }, [
    h("div", { class: "grid2" }, [
      field("Provider 名", "input-provider", "各工具中的路由名(默认 axon)", "axon"),
      field("显示名", "input-display", "axon", ""),
    ]),
    field("Base URL", "input-base", BRAND.gatewayUrl || "OpenAI 兼容网关地址,如 https://gateway.example/v1", ""),
    h("div", { id: "proxy-endpoint-hint", class: "hint proxy-endpoint-hint", hidden: "hidden" }, []),
    field("API Key", "input-key", "网关凭据", "", "password", true),
    endpointSection("Anthropic 端点", "input-anthropic", "留空自动推导:/api/v1 → /api/anthropic", "Claude 专用；留空时根据 Base URL 自动推导。"),
    endpointSection("ChatGPT 兼容端点", "input-chatgpt", "留空则与 Base URL 一致", "仅用于配置 Codex 的 base_url；留空时自动使用 Base URL。"),
    h("div", { class: "row conn-actions" }, [
      h("button", { id: "btn-save", class: "btn", type: "button", title: "保存并验证连接:拉取模型列表,成功后设为当前连接" }, ["保存"]),
      h("button", { id: "btn-set-active", class: "btn btn-ghost", type: "button", title: "只切换为当前连接,不重新拉取模型" }, ["设为当前"]),
      h("button", { id: "btn-del-config", class: "btn btn-danger", type: "button", title: "删除这套连接" }, ["删除"]),
    ]),
  ]);

  // 输入即清掉该字段的必填错误标记
  connPanel.querySelectorAll("input").forEach((el) => {
    el.addEventListener("input", () => {
      el.classList.remove("invalid");
      el.removeAttribute("aria-invalid");
    });
  });
  connPanel.querySelector<HTMLInputElement>("#input-provider")?.addEventListener("input", syncDisplayPlaceholder);

  const modelsCard = h("section", { class: "card models-sidebar card-lockable" }, [
    h("h2", { class: "models-title", "aria-label": "模型列表" }, [
      h("span", { id: "models-title-text" }, ["模型列表"]),
      h("div", { class: "fetch-right" }, [
        h("span", { id: "model-count", class: "hint" }, []),
        h("button", { id: "btn-fetch", class: "btn btn-tool", type: "button", title: "重新拉取模型列表(/models),并保存配置" }, ["重新拉取"]),
      ]),
    ]),
    h("label", { class: "row toggle", id: "doubao-filter-row" }, [
      h("input", { id: "chk-exclude-doubao", type: "checkbox", checked: "checked" }),
      h("span", {}, ["过滤 Doubao 系模型"]),
    ]),
    h("div", { class: "model-search-row", id: "model-search-row" }, [
      h("input", {
        id: "model-search",
        class: "input model-search-input",
        type: "search",
        placeholder: "搜索模型…",
        "aria-label": "搜索模型",
        autocomplete: "off",
      }),
    ]),
    h("div", { class: "model-select-row", id: "model-select-row" }, [
      h("button", { id: "btn-models-all", class: "btn btn-tool", type: "button", title: "勾选全部模型" }, ["全选"]),
      h("button", { id: "btn-models-none", class: "btn btn-tool", type: "button", title: "取消勾选全部模型" }, ["全不选"]),
      h("span", { id: "model-selected-info", class: "hint model-selected-info" }, []),
    ]),
    h("div", { id: "models-list", class: "models-list" }, [h("div", { class: "log-empty" }, ["填写网关后点「重新拉取」获取模型列表"])]),
    h("div", { class: "card-overlay" }, [overlayCta()]),
  ]);

  const toolsCard = h("section", { class: "card card-lockable" }, [
    h("h2", { class: "tools-title", "aria-label": "工具接入" }, [
      "工具接入",
      // 全局操作收进标题行右侧(与左侧模型卡片的「重新拉取」同款位置),不再占表头那一行
      h("div", { class: "tools-title-right" }, [
        h("button", { id: "btn-agent-inventory", class: "btn btn-tool", type: "button", title: "查看各 Agent 的接入详情、当前 provider 与同凭据重复项" }, ["接入详情"]),
        h("button", { id: "btn-refresh-all-models", class: "btn btn-tool", type: "button", title: "同步全部模型列表(仅更新各 Agent 的模型条目,不改 base_url / 密钥 / 默认模型)" }, ["同步模型"]),
        h("button", { id: "btn-upgrade-all", class: "btn btn-upgrade-all", type: "button", title: "升级全部(有新版本的 Agent)" }, ["升级"]),
        helpTipIcon(),
      ]),
    ]),
    h("div", { class: "card-body" }, [
      // 表头:与工具行同一套列网格(.tool-main),列名即各列含义;
      // 放在滚动容器内 sticky 吸顶 → 列宽与数据行严格一致(滚动条占位不影响对齐)
      h("div", { class: "tools-head", role: "row", "aria-label": "列标题" }, [
        h("span", { class: "th" }, [""]),
        h("span", { class: "th" }, ["Agent"]),
        h("span", { class: "th th-right" }, ["选项"]),
        h("span", { class: "th th-right" }, ["接入状态"]),
        h("span", { class: "th th-right" }, ["操作"]),
      ]),

      ...buildToolRows(),
    ]),
    h("div", { class: "card-overlay" }, [overlayCta()]),
  ]);

  root.append(
    h("div", { id: "toast-container", class: "toast-container", role: "status", "aria-live": "polite" }, []),
    h("header", { class: "header" }, [
      h("div", { class: "brand" }, [
        h("img", { class: "brand-icon", src: "/app-icon.png", alt: "Axon" }),
        h("div", { class: "brand-text" }, [
          h("div", { class: "brand-title" }, [
            h("h1", {}, ["Axon"]),
            h("span", { id: "app-version", class: "version" }, ["v…"]),
          ]),
          h("span", { class: "subtitle" }, ["统一接入自有模型网关"]),
        ]),
      ]),
      headerRight(),
    ]),

    h("div", { id: "guide-banner", class: "guide-banner" }, [
      h("span", { class: "guide-text" }, []),
      h("button", { id: "guide-close", class: "guide-close", type: "button", title: "关闭引导" }, ["×"]),
    ]),

    h("div", { id: "conn-host", class: "conn-host", hidden: "hidden" }, [connPanel]),

    // 主界面:左列模型列表一到底部;右列工具接入 + MCP 卡片
    h("main", { class: "main" }, [
      h("div", { class: "col col-models", id: "col-models" }, [modelsCard]),
      h("div", {
        id: "col-resizer",
        class: "col-resizer",
        role: "separator",
        "aria-orientation": "vertical",
        "aria-label": "拖动调整模型列表宽度",
        tabindex: "0",
        title: "拖动调整模型列表宽度",
      }, []),
      h("div", { class: "col col-right" }, [toolsCard, mcpCard()]),
    ]),
    // 运行日志不常驻界面:平时放在 hidden host 里,右上角设置菜单「运行日志」打开弹窗时移入
    h("div", { id: "log-host", class: "log-host", hidden: "hidden" }, [
      h("div", { class: "log-view", id: "log-view", role: "group", "aria-label": "日志显示格式" }, [
        h("button", { class: "log-view-btn", type: "button", "data-view": "normal", title: "普通:把日志翻译成看得懂的文字" }, ["普通"]),
        h("button", { class: "log-view-btn", type: "button", "data-view": "raw", title: "原始:完整技术日志(排错用)" }, ["原始"]),
      ]),
      h("div", { id: "output", class: "output" }, [
        h("div", { class: "log-empty" }, ["操作过程与结果会显示在这里"]),
      ]),
    ]),
  );

  // 窗口宽度跨过阈值时,行内动作列数跟着变(不是永远把多出来的动作收在「⋯」里)
  actionSlotsCurrent = actionSlots();
  window.addEventListener("resize", () => {
    window.clearTimeout(actionResizeTimer);
    actionResizeTimer = window.setTimeout(() => syncActionSlots(), 120);
  });
}

/** 连接管理里的可选端点区:默认折叠;有值时 summary 显示绿点。 */
function endpointSection(title: string, inputId: string, placeholder: string, hint: string): El {
  const dot = h("span", {
    class: "endpoint-dot",
    "data-dot-for": inputId,
    hidden: "hidden",
    title: "已填写",
    "aria-label": "已填写",
  }, []);
  const input = h("input", { id: inputId, class: "input", type: "text", placeholder });
  input.addEventListener("input", () => updateEndpointDot(inputId));
  return h("details", { class: "endpoint-section", "data-endpoint": inputId }, [
    h("summary", { class: "endpoint-summary" }, [
      h("span", { class: "endpoint-summary-title" }, [title]),
      dot,
      h("span", { class: "endpoint-chevron", "aria-hidden": "true" }, ["▸"]),
    ]),
    h("div", { class: "endpoint-body" }, [input, h("div", { class: "hint" }, [hint])]),
  ]);
}

function updateEndpointDot(inputId: string): void {
  const input = document.getElementById(inputId) as HTMLInputElement | null;
  const dot = document.querySelector<HTMLElement>(`[data-dot-for="${inputId}"]`);
  if (dot) dot.hidden = !input?.value.trim();
}

/** 显示名留空时,placeholder 继承 Provider 名。 */
function syncDisplayPlaceholder(): void {
  const display = document.getElementById("input-display") as HTMLInputElement | null;
  const provider = document.getElementById("input-provider") as HTMLInputElement | null;
  if (!display || !provider) return;
  display.placeholder = provider.value.trim() || appcfg.DEFAULT_PROVIDER_NAME;
}

function field(label: string, id: string, placeholder: string, value: string, type = "text", reveal = false): El {
  const input = h("input", { id, class: "input", type, placeholder, value });
  if (!reveal) {
    return h("label", { class: "field" }, [
      h("span", { class: "field-label" }, [label]),
      input,
    ]);
  }
  // reveal=true(密码字段):输入框右侧加眼睛按钮,点击切换明文/密文
  const eye = h("button", { class: "input-eye", type: "button", title: "显示 API Key" }, [icon("eye")]);
  eye.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    eye.replaceChildren(icon(show ? "eye-off" : "eye"));
    eye.title = show ? "隐藏 API Key" : "显示 API Key";
    eye.classList.toggle("active", show);
  });
  return h("label", { class: "field" }, [
    h("span", { class: "field-label" }, [label]),
    h("div", { class: "input-wrap" }, [input, eye]),
  ]);
}

/** 未连接时卡片蒙层里的引导:说明原因 + 直接跳到 Base URL 输入框。 */
function overlayCta(): El {
  return h("div", { class: "overlay-cta" }, [
    h("span", {}, ["先完成网关连接,这里才会启用"]),
    h("button", { class: "btn btn-small", type: "button", "data-focus": "input-base" }, ["去填写"]),
  ]);
}

/** 内联 SVG 图标(Lucide 风格 stroke 图标)。 */
const ICONS: Record<string, string> = {
  config:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  package:
    '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="m7.5 4.3 9 5.2"/>',
  sliders:
    '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
  "chevron-up": '<path d="m18 15-6-6-6 6"/>',
  "chevron-down": '<path d="m6 9 6 6 6-6"/>',
  "arrow-up": '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  "eye-off":
    '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
};

function icon(name: string): SVGSVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "2");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  el.innerHTML = ICONS[name] ?? ICONS.config;
  el.classList.add("btn-icon");
  return el;
}

/** Agent 品牌图标(内联 SVG):工具列表 / 接入详情 / 详情弹窗共用同一套。
    内部 id 加实例前缀,多份同时渲染(列表 + 弹窗)时不会撞 id。 */
let agentLogoSeq = 0;
function agentLogoEl(id: string): SVGSVGElement {
  const def = AGENT_LOGOS[id];
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  if (!def) {
    // 未收录的 Agent:退回线性包裹盒 glyph
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.innerHTML = ICONS.package;
    return svg;
  }
  svg.setAttribute("viewBox", def.viewBox);
  if (def.mono) {
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("fill-rule", "evenodd");
  }
  const uid = `al${++agentLogoSeq}-`;
  svg.innerHTML = def.svg.replaceAll('id="', `id="${uid}`).replaceAll("url(#", `url(#${uid}`);
  return svg;
}

/** 安装状态:品牌图标 + 右下角状态角标(绿点=已检测到 CLI / 灰点=未检测到 / 橙↑=有更新)。
    外层 button 承载点击与键盘焦点;桌面应用(WorkBuddy/CodeBuddy)不参与 CLI 检测,无角标。 */
function installIcon(id: string, name: string): El {
  const desktop = DESKTOP_TOOLS.has(id);
  const logo = h("span", { id: `agent-dot-${id}`, class: `agent-logo ${desktop ? "desktop" : "checking"}` }, [agentLogoEl(id)]);
  if (desktop) logo.title = "桌面应用(无 CLI,不做安装检测)";
  const badge = h("span", { class: "agent-badge", "aria-hidden": "true" }, [icon("arrow-up")]);
  const attrs: Record<string, string> = {
    id: `agent-btn-${id}`,
    class: "agent-install",
    type: "button",
    "aria-label": desktop ? `${name}:桌面应用,不做 CLI 检测` : `${name}:安装检测`,
  };
  if (desktop) attrs.disabled = "disabled";
  return h("button", attrs, [logo, badge]);
}

/** 「?」悬浮说明的分节:每节一个短标题 + 几行短句,不再一整段罗列所有说明。 */
function tipSection(title: string, items: El[]): El {
  return h("div", { class: "tip-sec" }, [h("div", { class: "tip-sec-title" }, [title]), ...items]);
}

/** 工具接入卡片标题行右侧的「?」图标:悬停展示图标与按钮说明(用真实图标,不用文字描述形状)。 */
function toolsHelpContent(): El {
  const row = (iconName: string, desc: string): El =>
    h("div", { class: "tip-row" }, [icon(iconName), h("span", {}, [desc])]);
  const kv = (label: string, desc: string): El =>
    h("div", { class: "tip-row" }, [h("span", { class: "tip-key tip-key-wide" }, [label]), h("span", {}, [desc])]);
  return h("div", { class: "tip-sections" }, [
    tipSection("每行的状态标签", [
      kv("已接入", "配置与当前网关一致（绿色）"),
      kv("待更新", "配置与当前连接不一致（橙色），点「配置」重写"),
      kv("未接入", "尚未写入该 Agent 的配置（灰色）"),
      kv("官方账号", "Codex 官方登录模式（蓝色）"),
    ]),
    tipSection("左侧图标", [
      row("package", "每个 Agent 用各自的品牌图标；右下角圆点：绿色 = 已检测到 CLI，灰色 = 未检测到（可点击选择安装方式）"),
      row("arrow-up", "橙色 ↑ 角标 = 有新版本，点击按现有方式升级"),
    ]),
    tipSection("按钮", [
      kv("配置", "每行唯一的主按钮：写入 / 更新接入配置（文件被外部改动过才备份 .bak-*）"),
      kv("⋯", "详情（配置状态 + 已配置模型）、同步模型列表、编辑配置文件、选择可见模型、从备份还原等"),
    ]),
    tipSection("开关", [
      kv("代理", "Codex：Responses→Chat 本地转换（官方账号模式自动停用）；Claude：Messages→Chat，模型按「配置」里的角色映射解析"),
      kv("自建网关 / 官方账号", "Codex 专用：点击即切换并写入配置，随后可一键重启 ChatGPT / Codex 生效"),
    ]),
    h("div", { class: "tip-note" }, ["Pi 行上的橙色 ext 角标 = 更新 Pi 扩展（packages）；升级 Pi 本体后也会自动更新"]),
  ]);
}

function helpTipIcon(): El {
  const tip = h("button", { class: "help-tip", type: "button", "aria-label": "图标与按钮说明" }, ["?"]);
  tip.addEventListener("mouseenter", () => showTip(tip, toolsHelpContent()));
  tip.addEventListener("mouseleave", hideTip);
  tip.addEventListener("focus", () => showTip(tip, toolsHelpContent()));
  tip.addEventListener("blur", hideTip);
  return tip;
}

// ---------------------------------------------------------------------------
// MCP 工具:联网搜索(web_search / web_fetch)与文生图(generate_image)并列,
// 都内置于 Axon 可执行文件,写进各 Agent 的 MCP 配置
// ---------------------------------------------------------------------------

type McpKind = flows.McpKind;

type McpChipRef = { tool: flows.McpTarget; label: string; btn: El };
type McpRowState = {
  chips: McpChipRef[];
  /** 最近一次自动检测时间(切到本模块时触发,15s 节流)。 */
  checkedAt: number;
  /** 端点探测缓存(60s):连续写多个 Agent 时不必每次重新探测。 */
  baseCache: { base: string; at: number } | null;
};

const MCP_ROWS: Record<McpKind, McpRowState> = {
  search: { chips: [], checkedAt: 0, baseCache: null },
  image: { chips: [], checkedAt: 0, baseCache: null },
};

/** 每一行在 DOM 里的元素 id(搜索沿用旧的 mcp-* id;生图用 mcp-image-* 段)。 */
function mcpDom(kind: McpKind): { row: string; agents: string; chipPrefix: string; writeBtn: string; removeBtn: string } {
  return kind === "search"
    ? { row: "mcp-server", agents: "mcp-agents", chipPrefix: "mcp-chip", writeBtn: "btn-mcp-write", removeBtn: "btn-mcp-remove" }
    : { row: "mcp-image-server", agents: "mcp-image-agents", chipPrefix: "mcp-image-chip", writeBtn: "btn-mcp-image-write", removeBtn: "btn-mcp-image-remove" };
}

function mcpHelpContent(): El {
  const row = (iconName: string, desc: string): El =>
    h("div", { class: "tip-row" }, [icon(iconName), h("span", {}, [desc])]);
  const note = (text: string): El => h("div", { class: "tip-note" }, [text]);
  return h("div", { class: "tip-sections" }, [
    tipSection("联网搜索", [
      note("把平台的 /api/v1/tools/search 与 /tools/fetch 包成 web_search / web_fetch；调用工具接口不占模型额度。"),
      note("走本网关的 Agent（尤其 Claude Code）用不了 Anthropic 服务端 WebSearch（网关会 422），这个 MCP 把联网能力接回来。"),
      note("搜索支持 site: / lang: / after: / before: / \"精确短语\" / -排除；抓取只支持公网 HTML 页面。"),
    ]),
    tipSection("文生图", [
      note("调用 OpenAI 兼容的 /images/generations，工具名 generate_image，默认模型 openai/gpt-image-2。"),
      note("size：auto / 1024x1024 / 1536x1024 / 1024x1536 / 2048x2048 / 2048x1152 / 3840x2160 / 2160x3840 或自定义；quality：auto / low / medium / high。"),
      note("图片保存到本机（默认 ~/Pictures/axon-images），调用时可指定保存路径。"),
    ]),
    tipSection("写入", [
      row("package", "两个服务都内置于 Axon（--mcp-search / --mcp-image），不依赖 Node.js / npm；移动 app 位置后需重新写入"),
      row("sliders", `只增删改 mcp_servers.${MCP_DEEPSEEK_SERVER} / ${MCP_IMAGE_SERVER} 各自这一条，其它 MCP server 原样保留；端点与 Key 复用当前连接`),
      row("config", "支持 10 个客户端：Codex、Claude Code、Pi、omp、OpenCode、Grok、Hermes、dsh、WorkBuddy、CodeBuddy"),
    ]),
    ...(BRAND.mcpDocUrl ? [h("div", { class: "tip-note" }, ["搜索接口文档可用卡片右上角「接口文档」打开。"])] : []),
  ]);
}

/** 一行 MCP 工具(标题 + 写入/移除 + 描述 + 各 Agent 状态芯片)。 */
function mcpRowEl(kind: McpKind): El {
  const dom = mcpDom(kind);
  const isImage = kind === "image";
  return h("div", { class: "mcp-row", id: dom.row }, [
    h("div", { class: "mcp-main" }, [
      h("div", { class: "tool-left" }, [
        h("span", { class: "tool-name" }, [isImage ? "文生图" : "DeepSeek 联网搜索"]),
      ]),
      h("div", { class: "mcp-actions" }, [
        h(
          "button",
          {
            class: "btn btn-tool primary",
            id: dom.writeBtn,
            type: "button",
            title: isImage
              ? "写入已接入本 app 的 Agent 的 MCP 配置(只改 axon-image 这一条 server)"
              : "写入已接入本 app 的 Agent 的 MCP 配置(只改这一条 server)",
          },
          ["写入"],
        ),
        h(
          "button",
          {
            class: "btn btn-tool",
            id: dom.removeBtn,
            type: "button",
            title: isImage
              ? "从各 Agent 的 MCP 配置里移除 axon-image 这一条(保留其它 MCP server)"
              : "从各 Agent 的 MCP 配置里移除该条目(保留其它 MCP server)",
          },
          ["移除"],
        ),
      ]),
    ]),
    h("div", { class: "mcp-desc" }, [
      isImage
        ? "内置生图服务 · generate_image · 端点与 Key 复用当前连接"
        : "内置搜索服务 · web_search + web_fetch · 端点与 Key 复用当前连接",
    ]),
    h("div", { class: "mcp-agents", id: dom.agents }, []),
  ]);
}

function mcpCard(): El {
  const tip = h("button", { class: "help-tip", type: "button", "aria-label": "MCP 工具说明" }, ["?"]);
  tip.addEventListener("mouseenter", () => showTip(tip, mcpHelpContent(), { wide: true }));
  tip.addEventListener("mouseleave", hideTip);
  tip.addEventListener("focus", () => showTip(tip, mcpHelpContent(), { wide: true }));
  tip.addEventListener("blur", hideTip);

  return h("section", { class: "card card-lockable", id: "mcp-card" }, [
    h("h2", { class: "tools-title", "aria-label": "MCP 工具" }, [
      h("span", {}, ["MCP 工具"]),
      h("div", { class: "tools-title-right" }, [
        ...(BRAND.mcpDocUrl
          ? [h("button", { class: "btn-link", id: "btn-mcp-doc", type: "button", title: "打开接口文档" }, ["接口文档"])]
          : []),
        tip,
      ]),
    ]),
    h("div", { class: "card-body mcp-body" }, [mcpRowEl("search"), mcpRowEl("image")]),
    h("div", { class: "card-overlay" }, [overlayCta()]),
  ]);
}

function mcpChipTitle(c: { label: string }, state: string, detail: string, base: string | null): string {
  const word = state === "ok" ? "已接入" : state === "stale" ? "待更新" : "未写入";
  return `${c.label}:${word}${base ? ` · ${base}` : ""}${detail ? `\n${detail}` : ""}\n点击写入该 Agent`;
}

function setMcpChip(c: McpChipRef, state: string, detail: string, base: string | null = null): void {
  c.btn.classList.remove("ok", "stale", "missing", "checking");
  c.btn.classList.add(state);
  c.btn.title = mcpChipTitle(c, state, detail, base);
}

function renderMcpChips(kind: McpKind): void {
  const st = MCP_ROWS[kind];
  const dom = mcpDom(kind);
  const host = document.getElementById(dom.agents);
  if (!host || st.chips.length > 0) return;
  for (const { tool, label } of flows.MCP_TARGETS) {
    const btn = h("button", { class: "mcp-chip missing", type: "button", id: `${dom.chipPrefix}-${tool}`, title: `${label}:检测中…` }, [label]);
    btn.addEventListener("click", () =>
      void run(`MCP 写入 ${label}`, async () => {
        await writeMcpOne(kind, tool);
      }),
    );
    host.append(btn);
    st.chips.push({ tool, label, btn });
  }
}

/** 各 Agent 的 MCP 接入状态(只读文件,不探测网络)。 */
async function detectMcpAll(kind: McpKind): Promise<void> {
  const st = MCP_ROWS[kind];
  renderMcpChips(kind);
  readFields();
  if (!config.baseUrl || !config.apiKey) {
    for (const c of st.chips) setMcpChip(c, "missing", "先完成网关连接(Base URL + API Key)");
    return;
  }
  await Promise.all(
    st.chips.map(async (c) => {
      setMcpChip(c, "checking", "检测中…");
      try {
        const r = await flows.detectMcp(c.tool, config, kind);
        setMcpChip(c, r.state, r.detail, r.base);
      } catch (e) {
        setMcpChip(c, "missing", `检测失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
}

/** 写前统一探测端点(结果缓存 60s)。 */
async function mcpResolvedBase(kind: McpKind): Promise<string> {
  const st = MCP_ROWS[kind];
  if (st.baseCache && Date.now() - st.baseCache.at < 60_000) return st.baseCache.base;
  const p = kind === "search" ? await flows.probeMcpGateway(config) : await flows.probeImageGateway(config);
  st.baseCache = { base: p.base, at: Date.now() };
  log([`${kind === "image" ? "生图端点" : "工具端点"}: ${p.base} —— ${p.note}`], p.ok ? "info" : "error");
  return p.base;
}

async function writeMcpOne(kind: McpKind, tool: flows.McpTarget): Promise<void> {
  readFields();
  if (!config.baseUrl || !config.apiKey) {
    notify("先完成网关连接(Base URL + API Key):MCP 凭据复用当前连接", "error");
    return;
  }
  const base = await mcpResolvedBase(kind);
  const r = await flows.configureMcp(tool, config, base, kind);
  log(r.lines);
  const label = flows.MCP_TARGETS.find((t) => t.tool === tool)?.label ?? tool;
  notify(r.changes.length > 0 ? `已写入 ${label} 的 MCP 配置` : `${label}: MCP 配置已是最新`, "info");
  await detectMcpAll(kind);
}

async function writeMcpAll(kind: McpKind): Promise<void> {
  readFields();
  if (!config.baseUrl || !config.apiKey) {
    notify("先完成网关连接(Base URL + API Key):MCP 凭据复用当前连接", "error");
    return;
  }
  const what = kind === "image" ? "文生图 MCP（generate_image）" : "联网搜索 MCP（web_search / web_fetch）";
  const ok = await confirmDialogAsync(
    {
      title: `写入 ${what} 配置？`,
      bullets: [
        "只新增 / 更新这一条 server，其它 MCP server 原样保留",
        "凭据与端点复用当前连接，切换连接后需重新写入",
      ],
    },
    "写入",
    "取消",
  );
  if (!ok) return;
  await run("MCP 写入", async () => {
    const r = await flows.configureMcpAll(config, true, kind);
    log(r.lines);
    MCP_ROWS[kind].baseCache = { base: r.base, at: Date.now() };
    notify(`${kind === "image" ? "生图" : "MCP"} 配置已更新(${r.changes.length} 处变更)`, r.probeOk ? "info" : "error");
    await detectMcpAll(kind);
  });
}

function removeMcpAllAction(kind: McpKind): void {
  const name = kind === "image" ? "axon-image" : "deepseek-search";
  confirmDialog(
    {
      title: `移除 ${name} 这条 MCP 配置？`,
      bullets: ["其它 MCP server 与文件其它内容保留", "文件被外部改动过时才会备份"],
    },
    () =>
      void run(kind === "image" ? "生图 MCP 移除" : "MCP 移除", async () => {
        const r = await flows.removeMcpAll(kind);
        log(r.lines);
        notify(`${kind === "image" ? "生图" : "MCP"} 条目已移除(${r.changes.length} 处变更)`, "info");
        await detectMcpAll(kind);
      }),
    "移除",
    "取消",
    "btn-danger-solid",
  );
}

/** 进入 MCP 模块时自动检测(15s 节流):两组工具的写入状态。 */
function initMcpCard(): void {
  renderMcpChips("search");
  renderMcpChips("image");
  document.getElementById("btn-mcp-write")?.addEventListener("click", () => void writeMcpAll("search"));
  document.getElementById("btn-mcp-remove")?.addEventListener("click", () => removeMcpAllAction("search"));
  document.getElementById("btn-mcp-image-write")?.addEventListener("click", () => void writeMcpAll("image"));
  document.getElementById("btn-mcp-image-remove")?.addEventListener("click", () => removeMcpAllAction("image"));
  if (BRAND.mcpDocUrl) {
    document.getElementById("btn-mcp-doc")?.addEventListener("click", () => void bridge.openUrl(BRAND.mcpDocUrl).catch(() => {}));
  }
  const card = document.getElementById("mcp-card");
  if (!card) return;
  // 卡片滚入视口(= 用户切到 MCP 侧)再检测
  const io = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      for (const kind of ["search", "image"] as const) {
        const st = MCP_ROWS[kind];
        if (Date.now() - st.checkedAt < 15_000) continue;
        st.checkedAt = Date.now();
        void detectMcpAll(kind);
      }
    },
    { threshold: 0.2 },
  );
  io.observe(card);
}

// ---------------------------------------------------------------------------
// Header 右侧:Codex 转换代理(端口固定展示 + 开关 + 帮助悬浮说明)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 代理开关:Codex(Responses↔Chat)/ Claude(Anthropic Messages↔Chat)
// 开关放在各自 Agent 行内;Codex 官方账号模式下隐藏并停用。
// ---------------------------------------------------------------------------

/** 行内紧凑开关(原生 checkbox,可键盘操作)。 */
function proxySwitchEl(kind: "codex" | "claude", enabled: boolean, title: string): El {
  const input = h("input", { type: "checkbox", id: `chk-${kind}-proxy`, "aria-label": title });
  (input as HTMLInputElement).checked = enabled;
  const label = h("label", { class: "proxy-toggle", id: `${kind}-proxy-wrap`, title }, [
    input,
    h("span", { class: "proxy-track" }, [h("span", { class: "proxy-thumb" }, [])]),
    h("span", { class: "proxy-text" }, ["代理"]),
  ]);
  input.addEventListener("change", () => {
    const on = (input as HTMLInputElement).checked;
    if (kind === "codex") void toggleCodexProxy(on, input as HTMLInputElement);
    else void toggleClaudeProxy(on, input as HTMLInputElement);
  });
  return label;
}

function codexProxySwitch(): El {
  const port = config.codexProxy?.port ?? CODX_PROXY_DEFAULT_PORT;
  return proxySwitchEl(
    "codex",
    config.codexProxy?.enabled ?? true,
    `Codex 转换代理 localhost:${port}:把 Codex 的 Responses 请求转成 Chat Completions 发给网关;官方账号模式下自动停用`,
  );
}

function claudeProxySwitch(): El {
  const port = config.claudeProxy?.port ?? CLAUDE_PROXY_DEFAULT_PORT;
  return proxySwitchEl(
    "claude",
    config.claudeProxy?.enabled ?? false,
    `Claude 转换代理 localhost:${port}:把 Anthropic Messages 转成 Chat Completions,并按「Claude 模型映射」把角色模型解析到网关模型`,
  );
}

/** 连接表单里的「生效端点」提示:代理决定 Agent 写入哪个端点,Base URL 始终是网关上游。 */
function syncProxyEndpointHint(): void {
  const el = document.getElementById("proxy-endpoint-hint");
  if (!el) return;
  const parts: string[] = [];
  if (config.claudeProxy?.enabled) parts.push(`Claude → http://localhost:${config.claudeProxy.port ?? CLAUDE_PROXY_DEFAULT_PORT}`);
  if (config.codexAccount !== "official") {
    if (appcfg.resolvedCodexBaseUrlSource(config) === "chatgpt") {
      parts.push(`Codex → ${config.chatgptBaseUrl.trim()} (ChatGPT 兼容端点直连)`);
    } else if (config.codexProxy?.enabled ?? true) {
      parts.push(`Codex → http://localhost:${config.codexProxy?.port ?? CODX_PROXY_DEFAULT_PORT}`);
    }
  }
  el.hidden = parts.length === 0;
  el.textContent = parts.length > 0
    ? `生效端点: ${parts.join(" · ")}`
    : "";
}

/** 开启/关闭 Codex 转换代理:开关即改写已写入的 Codex 端点(强绑定);关闭需二次确认。 */
async function toggleCodexProxy(on: boolean, input: HTMLInputElement): Promise<void> {
  if (!on) {
    const ok = await confirmDialogAsync(
      {
        title: "关闭 Codex 转换代理？",
        bullets: [
          "Codex 将直接连接网关",
          "网关 /responses 不可用时（如 gpt-5.6 家族）会报 502 或「Model resources are currently busy」",
        ],
      },
      "关闭",
      "取消",
    );
    if (!ok) {
      input.checked = true;
      return;
    }
  }
  config.codexProxy = { enabled: on, port: CODX_PROXY_DEFAULT_PORT };
  await persistConfig();
  if (on) {
    const started = await ensureCodexProxy();
    if (!started) {
      input.checked = false;
      config.codexProxy = { enabled: false, port: CODX_PROXY_DEFAULT_PORT };
      await persistConfig();
      notify("Codex 转换代理启动失败,请检查网关地址与端口占用", "error");
      return;
    }
  } else {
    await bridge.proxyStop().catch(() => {});
  }
  // 强绑定:已写入的 Codex 端点跟随开关改指代理/网关(未写入过则等「配置」按开关写入)
  let synced = false;
  try {
    const r = await flows.syncCodexProxyEndpoint(config);
    log(r.lines);
    synced = r.changed;
  } catch (e) {
    notify(`Codex 端点同步失败: ${e}(请点「配置」重写)`, "error");
  }
  void detectAgentConfigOne("codex");
  syncProxyEndpointHint();
  notify(on ? `Codex 转换代理已开启${synced ? ",端点已改指本机代理" : ""}` : `Codex 转换代理已关闭${synced ? ",端点已改回网关" : ""}`, "info");
}

/** 开启/关闭 Claude 转换代理;已配置过 Claude 时顺带改写 settings.json 的端点。 */
async function toggleClaudeProxy(on: boolean, input: HTMLInputElement): Promise<void> {
  const prev = config.claudeProxy;
  config.claudeProxy = { enabled: on, port: CLAUDE_PROXY_DEFAULT_PORT };
  await persistConfig();
  if (on) {
    try {
      await flows.ensureClaudeProxy(config);
    } catch (e) {
      input.checked = false;
      config.claudeProxy = prev ?? { enabled: false, port: CLAUDE_PROXY_DEFAULT_PORT };
      await persistConfig();
      notify(`Claude 转换代理启动失败: ${e}`, "error");
      return;
    }
  } else {
    await bridge.claudeProxyStop().catch(() => {});
  }
  await reapplyClaudeConfig();
  void detectAgentConfigOne("claude");
  syncProxyEndpointHint();
  notify(
    on
      ? "Claude 转换代理已开启(端点指向本机;已配置过 Claude 的会同步改写)"
      : "Claude 转换代理已关闭(Claude 直连 Anthropic 端点)",
    "info",
  );
}

/** Claude 已接入时,按当前代理开关重写 settings.json(未配置过则等用户点「配置」)。 */
async function reapplyClaudeConfig(): Promise<void> {
  try {
    const chk = await flows.detectAgentConfig("claude", config);
    if (chk.state === "missing") return;
    const roles = await flows.getClaudeCurrentRoles();
    if (!roles) return;
    const r = await flows.configureClaude(config, roles);
    log(r.lines);
    void detectAgentConfigOne("claude");
  } catch (e) {
    notify(`改写 Claude 配置失败: ${e}`, "error");
  }
}

// ---------------------------------------------------------------------------
// Codex 账号模式:官方账号(ChatGPT 登录)/ 自建网关(本 app 写入)
// ---------------------------------------------------------------------------

/** Codex 行右侧的账号模式:切换即完整应用(写入配置 -> 提示重启),不再要求再点「配置」。 */
function codexAccountToggle(): El {
  const wrap = h("div", { class: "seg", id: "codex-account-seg", role: "radiogroup", "aria-label": "Codex 账号模式" }, []);
  const item = (mode: appcfg.CodexAccount, text: string, title: string): El => {
    const input = h("input", { type: "radio", name: "codex-account-mode", value: mode });
    input.addEventListener("change", () => {
      if (input.checked) {
        void run("切换 Codex 模式", async () => {
          await switchCodexMode(mode);
        });
      }
    });
    return h("label", { class: "seg-item", "data-mode": mode, title }, [input, h("span", {}, [text])]);
  };
  wrap.append(
    item("custom", "自建网关", "使用当前连接"),
    item("official", "官方账号", "使用 ChatGPT 登录"),
  );
  return wrap;
}

/** 同步 radio 选中态(载入配置 / 切换完成后调用)。 */
function syncCodexAccountToggle(): void {
  document.querySelectorAll<HTMLInputElement>("#codex-account-seg input[type=radio]").forEach((input) => {
    const on = input.value === config.codexAccount;
    input.checked = on;
    input.closest(".seg-item")?.classList.toggle("active", on);
  });
  // 官方账号模式或 ChatGPT 兼容端点直连时,Codex 不走本机转换代理
  const wrap = document.getElementById("codex-proxy-wrap");
  if (wrap) wrap.hidden = config.codexAccount === "official" || appcfg.resolvedCodexBaseUrlSource(config) === "chatgpt";
}

/** 切换账号模式弹窗:只列关键事实,其余配置细节不展示。 */
function codexModeSwitchModal(target: appcfg.CodexAccount, authExists: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const official = target === "official";
    const fact = (label: string, value: string, warn = false): El =>
      h("div", { class: "mode-fact" }, [
        h("span", { class: "mode-fact-label" }, [label]),
        h("span", { class: `mode-fact-value${warn ? " warn" : ""}` }, [value]),
      ]);
    const facts: El[] = official
      ? [
          fact("官方登录", authExists ? "保留，无需重新登录" : "尚未登录，切换后需要登录", !authExists),
          fact("自建模型列表", "保留"),
        ]
      : [fact("官方登录", "保留，无需重新登录")];
    const overlay = h("div", { class: "modal-overlay" }, []);
    const cancel = h("button", { class: "btn btn-ghost", type: "button" }, ["取消"]);
    const ok = h("button", { class: "btn", type: "button", id: "btn-codex-mode-ok" }, ["确认切换"]);
    const modal = h("div", { class: "modal modal-sm codex-switch-modal" }, [
      h("h3", {}, [official ? "切换到官方账号" : "切换到自建网关"]),
      h("div", { class: "mode-facts" }, facts),
      h("div", { class: "restart-required" }, ["需要重启 ChatGPT 后生效"]),
      h("div", { class: "modal-footer" }, [cancel, ok]),
    ]);
    const close = (result: boolean): void => {
      overlay.remove();
      resolve(result);
    };
    cancel.addEventListener("click", () => close(false));
    ok.addEventListener("click", () => close(true));
    overlayDismissers.set(overlay, () => close(false));
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(false);
    });
    overlay.append(modal);
    document.body.append(overlay);
  });
}

/** 切换并完整应用 Codex 账号模式(不需要用户再点「配置」)。 */
async function switchCodexMode(mode: appcfg.CodexAccount): Promise<void> {
  readFields();
  const prev = config.codexAccount;
  const authExists = mode === "official" ? await flows.codexAuthExists().catch(() => false) : false;
  const ok = await codexModeSwitchModal(mode, authExists);
  if (!ok) {
    syncCodexAccountToggle();
    return;
  }
  config.codexAccount = mode;
  try {
    if (mode === "official") {
      await bridge.proxyStop().catch(() => {});
      const r = await flows.configureCodex(config, []);
      log(["—— Codex 官方账号 ——", ...r.lines]);
      await persistConfig().catch(() => {});
      syncCodexAccountToggle();
      syncProxyEndpointHint();
      await detectAgentConfigOne("codex");
      notify("已切换到官方账号", "info");
      await promptClientRestart();
      return;
    }
    if (!validateProvider()) {
      config.codexAccount = prev;
      syncCodexAccountToggle();
      return;
    }
    const ids = await ensureModels();
    if (!ids) {
      config.codexAccount = prev;
      syncCodexAccountToggle();
      return;
    }
    const listed = await resolveCodexListed(ids);
    if (!listed) {
      config.codexAccount = prev;
      syncCodexAccountToggle();
      return;
    }
    const r = await flows.configureCodex(config, ids, listed);
    log(["—— Codex 自建网关 ——", ...r.lines]);
    rememberCodexChoice(listed, ids);
    if (config.codexProxy?.enabled ?? true) await ensureCodexProxy().catch(() => false);
    await persistConfig().catch(() => {});
    syncCodexAccountToggle();
    syncProxyEndpointHint();
    await detectAgentConfigOne("codex");
    notify("已切换到自建网关", "info");
    await promptClientRestart();
  } catch (e) {
    config.codexAccount = prev;
    syncCodexAccountToggle();
    throw e;
  }
}

/** 工具行上的「待重启」角标:用户选择稍后时保留,点击可再次弹出重启提示。 */
function setCodexPendingRestart(on: boolean): void {
  const badge = document.getElementById("codex-restart-badge");
  if (badge) badge.style.display = on ? "" : "none";
}

/** 配置写入后若检测到正在运行的 ChatGPT / Codex 桌面客户端,弹窗引导一键重启。 */
async function promptClientRestart(): Promise<void> {
  if (restartPromptOpen) return;
  let clients: bridge.RunningDesktopClient[] = [];
  let detectFailed = false;
  try {
    clients = await bridge.listDesktopClients();
  } catch {
    detectFailed = true;
  }
  if (!detectFailed && clients.length === 0) {
    setCodexPendingRestart(false);
    notify("配置已更新，打开 ChatGPT 后生效", "info");
    return;
  }
  setCodexPendingRestart(true);
  restartPromptOpen = true;
  await new Promise<void>((resolve) => {
    const overlay = h("div", { class: "modal-overlay" }, []);
    const runningNames = [...new Set(clients.map((c) => c.name))].join("、");
    const restartText = detectFailed
      ? "请手动重启 ChatGPT 后生效"
      : `检测到 ${runningNames} 正在运行，需重启后生效`;
    const later = h("button", { class: "btn btn-ghost", type: "button" }, [detectFailed ? "我已重启" : "稍后"]);
    const restartBtn = h("button", { class: "btn", type: "button", id: "btn-restart-client" }, [detectFailed ? "知道了" : "立即重启"]);
    const modal = h("div", { class: "modal modal-sm restart-modal" }, [
      h("h3", {}, ["重启 ChatGPT"]),
      h("div", { class: "restart-required" }, [restartText]),
      h("div", { class: "modal-footer" }, detectFailed ? [restartBtn] : [later, restartBtn]),
    ]);
    const close = (): void => {
      overlay.remove();
      restartPromptOpen = false;
      resolve();
    };
    later.addEventListener("click", () => {
      // 稍后:保留待重启角标,等用户下次点击再处理
      close();
    });
    restartBtn.addEventListener("click", () => {
      if (detectFailed) {
        setCodexPendingRestart(false);
        close();
        return;
      }
      restartBtn.setAttribute("disabled", "disabled");
      restartBtn.textContent = "正在重启…";
      void bridge
        .restartDesktopClients()
        .then((res) => {
          if (res.failed.length > 0 || res.restarted.length === 0) {
            notify(`重启失败: ${res.failed.join("、") || "未重启客户端"}`, "error");
            restartBtn.removeAttribute("disabled");
            restartBtn.textContent = "立即重启";
            setCodexPendingRestart(true);
            return;
          }
          setCodexPendingRestart(false);
          notify(`已重启 ${res.restarted.join("、")}`, "info");
          close();
        })
        .catch((e) => {
          notify(`重启失败: ${e}`, "error");
          restartBtn.removeAttribute("disabled");
          restartBtn.textContent = "立即重启";
        });
    });
    overlayDismissers.set(overlay, close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    overlay.append(modal);
    document.body.append(overlay);
  });
}

/** Header 网关状态:红绿灯 + 当前配置名;地址收进 tooltip,点击打开连接管理。 */
function gatewayChip(): El {
  const chip = h("button", { id: "gw-chip", class: "gw-chip", type: "button", title: "连接管理:切换或维护网关连接" }, [
    h("span", { id: "conn-status", class: "conn-status-dot status-idle", title: "未测试连接" }, []),
    h("span", { id: "gw-name", class: "gw-name" }, ["未连接"]),
    h("span", { class: "gw-chip-caret", "aria-hidden": "true" }, ["▾"]),
  ]);
  chip.addEventListener("click", () => openProfileModal());
  return chip;
}

/** 把当前激活连接投影到 header 状态条:默认只显示配置名(=显示名),地址放 tooltip。 */
function renderGatewayChip(): void {
  const name = document.getElementById("gw-name");
  const p = appcfg.activeProfile(config);
  const label = p ? appcfg.effectiveDisplayName(p) : "";
  if (name) name.textContent = label || "未连接";
  const chip = document.getElementById("gw-chip");
  if (chip) {
    chip.title = p?.baseUrl
      ? `连接管理:${label} · ${p.baseUrl}${p.apiKey ? "" : "(未填 API Key)"}`
      : "连接管理:尚未配置网关";
  }
}

/** Header 右侧:当前配置 + 开机自启 + App 更新提示 + 设置菜单(调试接口等低频开关收进去)。 */
function headerRight(): El {
  return h("div", { class: "header-right" }, [
    gatewayChip(),
    h("span", { class: "header-divider" }, []),
    h("span", { class: "proxy-title" }, ["开机自启"]),
    autostartToggle(),
    h("span", { class: "header-divider" }, []),
    appUpdateWidget(),
    settingsMenu(),
  ]);
}

/** Header 右上角「设置」:齿轮按钮 + 弹出的小面板(当前只有调试接口开关)。 */
function settingsMenu(): El {
  const btn = h(
    "button",
    { id: "btn-settings", class: "settings-btn", type: "button", title: "设置", "aria-haspopup": "menu", "aria-expanded": "false" },
    [icon("config")],
  );
  const pop = h("div", { id: "settings-pop", class: "settings-pop", role: "menu" }, [
    h("button", { id: "btn-open-log", class: "settings-action", type: "button", title: "查看运行日志" }, [
      h("span", { class: "settings-action-text" }, [
        h("span", { class: "settings-row-title" }, ["运行日志"]),
        h("span", { class: "settings-row-sub" }, ["操作过程与完整技术日志（排错用）"]),
      ]),
      h("span", { class: "settings-action-go" }, ["查看"]),
    ]),
    h("div", { class: "settings-sep" }, []),
    h("div", { class: "settings-row" }, [
      h("div", { class: "settings-row-text" }, [
        h("div", { class: "settings-row-title" }, ["调试接口"]),
        h("div", { class: "settings-row-sub" }, ["本机 127.0.0.1:17324 暴露配置(脱敏)/ 日志 / Agent 状态,供 MCP 读取"]),
      ]),
      debugToggle(),
    ]),
  ]);
  const setOpen = (open: boolean): void => {
    pop.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
  };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setOpen(!pop.classList.contains("open"));
  });
  pop.addEventListener("click", (e) => e.stopPropagation());
  pop.querySelector("#btn-open-log")?.addEventListener("click", () => {
    setOpen(false);
    openLogModal();
  });
  document.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setOpen(false);
  });
  return h("div", { class: "settings-wrap" }, [btn, pop]);
}

/** Header 右上:App 自身更新提示(默认隐藏,检测到新版才显示)。 */
function appUpdateWidget(): El {
  return h("span", { id: "app-update-chip", class: "app-update-chip", style: "display:none" }, []);
}

/** 窗口重新可见/聚焦时的重查节流:30 分钟内不重复打 GitHub API。 */
const APP_UPDATE_RECHECK_INTERVAL_MS = 30 * 60 * 1000;
let appUpdateCheckedAt = 0;

/** 检查 App 更新:有新版则显示更新条;macOS「一键升级」,Windows「去下载」。
 *  force=false 时受 30 分钟节流(供窗口可见/聚焦时的重查用)。 */
async function checkAppUpdate(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - appUpdateCheckedAt < APP_UPDATE_RECHECK_INTERVAL_MS) return;
  appUpdateCheckedAt = now;
  try {
    const info = await bridge.appCheckUpdate();
    const chip = document.getElementById("app-update-chip");
    if (!chip) return;
    if (!info.updateAvailable) {
      // 重查时已无新版(如手动升级过):收起旧提示
      chip.replaceChildren();
      chip.style.display = "none";
      return;
    }
    chip.replaceChildren();
    const isMac = navigator.userAgent.includes("Mac");
    const btn = h("button", { class: "btn btn-small", type: "button", title: isMac ? "一键升级:执行 brew upgrade axon-llm-dispenser" : "前往 GitHub Release 下载新版安装包" }, [isMac ? "升级" : "下载"]);
    btn.addEventListener("click", () => {
      if (isMac) {
        confirmDialog({ title: `升级 Axon 到 v${info.latest}？`, bullets: ["将执行 brew upgrade axon-llm-dispenser", "升级完成后应用会自动重启"] }, () => {
          notify("brew 升级进行中,期间请勿强制退出;完成后应用自动重启为新版", "info");
          void bridge.appUpdateMacos().then(
            () => notify("升级完成,应用即将重启", "info"),
            (e) => notify(`升级失败: ${e}`, "error"),
          );
        });
      } else {
        void bridge.openUrl(info.url);
      }
    });
    chip.append(h("span", { class: "proxy-title" }, [`发现新版本 v${info.latest}`]), btn);
    chip.style.display = "inline-flex";
  } catch {
    // 更新检查失败(离线/GitHub 不可达):静默
  }
}

/** 开机自启开关(header):状态由 OS 侧(LaunchAgent/注册表)真实回填。 */
function autostartToggle(): El {
  const sw = h("input", { type: "checkbox", id: "chk-autostart", "aria-label": "开机自启" });
  sw.addEventListener("change", () => void toggleAutostart(sw as HTMLInputElement));
  return h("label", { class: "switch" }, [sw, h("span", { class: "slider" }, [])]);
}

async function toggleAutostart(box: HTMLInputElement): Promise<void> {
  try {
    if (box.checked) {
      await autostartEnable();
      notify("已开启开机自启:登录时自动打开 Axon", "info");
    } else {
      await autostartDisable();
      notify("已关闭开机自启", "info");
    }
  } catch (e) {
    notify(`设置开机自启失败: ${e}`, "error");
    box.checked = await fallbackAutostartChecked(box.checked, autostartIsEnabled); // 回滚到真实状态
  }
}

// ---------------------------------------------------------------------------
// 调试模式:本地 HTTP 接口(供 MCP 读取配置/日志/Agent 状态并触发白名单动作)
// ---------------------------------------------------------------------------

let debugOn = false;
let debugPort = 17324;
let debugPollTimer = 0;
let debugSnapshotTimer = 0;

function debugToggle(): El {
  const sw = h("input", { type: "checkbox", id: "chk-debug", "aria-label": "调试模式" });
  sw.addEventListener("change", () => void toggleDebug(sw as HTMLInputElement));
  return h(
    "label",
    {
      class: "switch",
      title: "调试模式:仅在本机 127.0.0.1:17324 暴露配置(默认脱敏)/日志/Agent 状态,供 MCP 读取;默认关闭",
    },
    [sw, h("span", { class: "slider" }, [])],
  );
}

async function toggleDebug(box: HTMLInputElement): Promise<void> {
  const on = box.checked;
  const port = config.debug?.port ?? 17324;
  if (on) {
    try {
      const st = await bridge.debugStart(port);
      debugOn = true;
      debugPort = st.port ?? port;
      config.debug = { enabled: true, port: debugPort };
      await persistConfig();
      startDebugLoops();
      notify(`调试模式已开启: ${st.url ?? `http://127.0.0.1:${debugPort}`}(仅本机;MCP: node scripts/axon-mcp.mjs)`, "info");
    } catch (e) {
      box.checked = false;
      debugOn = false;
      notify(`调试模式启动失败: ${e}`, "error");
    }
    return;
  }
  debugOn = false;
  stopDebugLoops();
  await bridge.debugStop().catch(() => {});
  config.debug = { enabled: false, port: debugPort };
  await persistConfig();
  notify("调试模式已关闭", "info");
}

/** 启动时按配置恢复调试服务。 */
async function syncDebugOnBoot(): Promise<void> {
  const box = document.getElementById("chk-debug") as HTMLInputElement | null;
  if (!config.debug?.enabled) {
    if (box) box.checked = false;
    return;
  }
  try {
    const st = await bridge.debugStart(config.debug.port ?? 17324);
    debugOn = true;
    debugPort = st.port ?? 17324;
    if (box) box.checked = true;
    startDebugLoops();
  } catch (e) {
    debugOn = false;
    if (box) box.checked = false;
    console.warn("[debug]", e);
  }
}

function startDebugLoops(): void {
  stopDebugLoops();
  debugPollTimer = window.setInterval(() => {
    void bridge
      .debugPollCommands()
      .then((cmds) => {
        for (const c of cmds) void handleDebugCommand(c);
      })
      .catch(() => {});
  }, 500);
  debugSnapshotTimer = window.setInterval(() => void pushDebugAgents(), 30000);
  void pushDebugAgents();
}

function stopDebugLoops(): void {
  if (debugPollTimer) window.clearInterval(debugPollTimer);
  if (debugSnapshotTimer) window.clearInterval(debugSnapshotTimer);
  debugPollTimer = 0;
  debugSnapshotTimer = 0;
}

const toolLabel = (tool: string): string => toolSpecs.find((s) => s.id === tool)?.name ?? tool;

/** 把各 Agent 的配置检测快照推给后端(/agents)。 */
async function pushDebugAgents(): Promise<void> {
  if (!debugOn) return;
  const tools = [...Object.keys(AGENT_CLIS), ...DESKTOP_TOOLS];
  const out: Record<string, unknown>[] = [];
  for (const tool of tools) {
    try {
      const r = await flows.detectAgentConfig(tool, config);
      out.push({
        tool,
        label: toolLabel(tool),
        state: r.state,
        baseUrl: r.baseUrl,
        expectedBaseUrl: r.expectedBaseUrl,
        keyMatches: r.keyMatches,
      });
    } catch (e) {
      out.push({ tool, label: toolLabel(tool), error: String(e) });
    }
  }
  await bridge
    .debugPushAgents({
      updatedAt: new Date().toISOString(),
      provider: config.provider,
      baseUrl: config.baseUrl,
      tools: out,
    })
    .catch(() => {});
}

/** 执行 MCP 排入的白名单动作,并把结果回报给后端。 */
async function handleDebugCommand(cmd: bridge.DebugCommand): Promise<void> {
  try {
    let result: unknown;
    switch (cmd.action) {
      case "ping":
        result = { pong: true };
        break;
      case "snapshot_agents":
        await pushDebugAgents();
        result = { pushed: true };
        break;
      case "detect_agent": {
        const tool = String(cmd.args?.tool ?? "");
        if (!tool) throw new Error("缺少 tool");
        result = await flows.detectAgentConfig(tool, config);
        break;
      }
      case "refresh_models": {
        const ids = await refreshModelsForActive();
        result = { models: ids ?? readModelIds(), count: (ids ?? readModelIds()).length };
        break;
      }
      case "get_state":
        result = {
          provider: config.provider,
          displayName: config.displayName,
          baseUrl: config.baseUrl,
          codexAccount: config.codexAccount,
          codexProxy: config.codexProxy,
          claudeProxy: config.claudeProxy,
          models: readModelIds(),
        };
        break;
      default:
        throw new Error(`不支持的动作 ${cmd.action}`);
    }
    await bridge.debugPostResult(cmd.id, true, result);
  } catch (e) {
    await bridge.debugPostResult(cmd.id, false, { error: String(e) }).catch(() => {});
  }
}

/** 自定义下拉选择器(替代原生 select,匹配应用视觉)。
 *  options 与 opts.labels 按引用读取(profile 增删后直接改数组即可),set() 供外部同步选中项。 */
function customSelect(
  options: string[],
  initial: string,
  onChange: (v: string) => void,
  opts?: { labels?: string[]; filterPlaceholder?: string },
): { el: El; value: () => string; set: (v: string) => void } {
  const labelOf = (v: string): string => opts?.labels?.[options.indexOf(v)] ?? v;
  let current = options.includes(initial) ? initial : options[0] ?? "";
  const valueSpan = h("span", { class: "cselect-value" }, [labelOf(current)]);
  const btn = h("button", { class: "cselect-btn", type: "button" }, [valueSpan, h("span", { class: "cselect-arrow" }, ["▾"])]);
  const filter = h("input", { class: "cselect-filter", type: "text", placeholder: opts?.filterPlaceholder ?? "搜索模型…" });
  const list = h("div", { class: "cselect-list" }, []);
  const popup = h("div", { class: "cselect-popup" }, [filter, list]);
  const wrap = h("div", { class: "cselect" }, [btn, popup]);

  const close = (): void => popup.classList.remove("open");
  const set = (v: string): void => {
    current = v;
    valueSpan.textContent = labelOf(v);
  };
  const render = (): void => {
    list.replaceChildren();
    const q = filter.value.toLowerCase();
    for (const o of options) {
      const label = labelOf(o);
      if (q && !label.toLowerCase().includes(q)) continue;
      const item = h("button", { class: "cselect-item", type: "button" }, [label]);
      if (o === current) item.classList.add("active");
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        set(o);
        close();
        onChange(o);
      });
      list.append(item);
    }
  };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = popup.classList.toggle("open");
    if (isOpen) {
      const rect = btn.getBoundingClientRect();
      popup.style.top = `${rect.bottom + 4}px`;
      popup.style.left = `${rect.left}px`;
      popup.style.width = `${rect.width}px`;
      popup.style.maxHeight = `${Math.max(120, window.innerHeight - rect.bottom - 16)}px`;
      filter.value = "";
      render();
      filter.focus();
    }
  });
  filter.addEventListener("input", render);
  filter.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", close);
  return { el: wrap, value: () => current, set };
}

/** 工具卡片动作:key 段进 DOM id(ASCII,供测试与脚本引用);label 是行内两字按钮,menuLabel 是「⋯」菜单里的完整文案。 */
const ACTIONS: Record<string, { label: string; menuLabel: string; title: string }> = {
  config: { label: "配置", menuLabel: "配置", title: "配置(覆盖现有配置;外部改动过才备份 .bak-*)" },
  refresh: { label: "同步", menuLabel: "同步模型列表", title: "仅更新模型列表:只写模型相关配置,不改 base_url / 密钥 / 默认模型(外部改动过才备份)" },
  models: { label: "选模", menuLabel: "选择可见模型", title: `选择 Codex 可见模型(${CODX_MAX_LISTED_MODELS} 个上限;未选中的写 visibility=hide,仅在 models.json 里生效)` },
  detail: { label: "详情", menuLabel: "详情", title: "查看该 Agent 的配置状态与已配置模型" },
  restore: { label: "还原", menuLabel: "从备份还原", title: "从备份还原" },
  token: { label: "生成", menuLabel: "生成鉴权 Token", title: "生成鉴权 Token" },
  authoff: { label: "关闭", menuLabel: "关闭鉴权", title: "关闭鉴权" },
  edit: { label: "详情", menuLabel: "编辑配置文件", title: "查看并编辑该 Agent 的配置文件(带行号与格式校验)" },
};

/** 行内只保留「配置」一个主按钮;其余动作(同步 / 状态 / 详情 / 选模 / 还原等)统一收进「⋯」。
 *  行内再配一个状态小标签(已接入 / 待更新 / 未接入),一眼能看出每行是否已配置。 */
const ACTION_SLOTS = ["config"];
/** 破坏性/低频动作永远收进「⋯」,不随宽度外露(Reasonix 的「生成」也在内)。 */
const MENU_ONLY = new Set(["restore", "authoff", "token"]);

/** 行内始终只放 1 列(「配置」);不再随视口宽度外露其它动作。 */
function actionSlots(): number {
  return 1;
}

type ToolSpec = {
  id: string;
  name: string;
  actions: string[];
  /** ⑤ 特殊角标列(Pi 扩展 / Codex 待重启)。 */
  special: El | null;
  /** ⑥ 账号模式切换(Codex 独有)。 */
  account: El | null;
  /** ⑦ 代理开关(Claude / Codex)。 */
  proxy: El | null;
  grid?: El;
  menu?: El;
  more?: El;
  buttons?: Map<string, El>;
};
const toolSpecs: ToolSpec[] = [];
let actionSlotsCurrent = 0;
let actionResizeTimer = 0;

/** 桌面应用(无 CLI 可检测):不参与安装/升级检测,只做配置一致性检测。 */
const DESKTOP_TOOLS = new Set(["workbuddy", "codebuddy"]);

/** Agent 列表按名称排序(大小写不敏感;如 Claude Code → CodeBuddy → Codex → DeepSeek Harness …)。 */
function byToolName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, "en", { sensitivity: "base" });
}

/** 构建「工具接入」的全部工具行:顺序按 Agent 名称排序(与 toolSpecs 保持一致)。 */
function buildToolRows(): El[] {
  const defs: Array<{ id: string; name: string; actions: string[]; extras?: { account?: El | null; proxy?: El | null } }> = [
    { id: "claude", name: "Claude Code", actions: ["config", "detail", "restore"], extras: { proxy: claudeProxySwitch() } },
    { id: "codex", name: "Codex", actions: ["config", "detail", "refresh", "models", "restore"], extras: { account: codexAccountToggle(), proxy: codexProxySwitch() } },
    { id: "dsh", name: "DeepSeek Harness (dsh)", actions: ["config", "detail", "refresh", "restore"] },
    { id: "pi", name: "Pi agent", actions: ["config", "detail", "restore"] },
    { id: "omp", name: "Oh My Pi", actions: ["config", "detail", "refresh", "restore"] },
    { id: "reasonix", name: "Reasonix", actions: ["config", "detail", "refresh", "token", "authoff", "restore"] },
    { id: "opencode", name: "OpenCode", actions: ["config", "detail", "refresh", "restore"] },
    { id: "grok", name: "Grok", actions: ["config", "detail", "refresh", "restore"] },
    { id: "workbuddy", name: "WorkBuddy", actions: ["config", "detail", "refresh", "restore"] },
    { id: "codebuddy", name: "CodeBuddy", actions: ["config", "detail", "refresh", "restore"] },
    { id: "hermes", name: "Hermes", actions: ["config", "detail", "refresh", "restore"] },
  ].sort(byToolName);
  const rows = defs.map((d) => toolCard(d.id, d.name, d.actions, d.extras));
  toolSpecs.sort(byToolName);
  return rows;
}

function toolCard(
  id: string,
  name: string,
  actions: string[],
  extras?: { account?: El | null; proxy?: El | null },
): El {
  // 每个 Agent 都带「详情」:打开其配置文件的编辑器(行号 + 格式校验)
  const spec: ToolSpec = {
    id,
    name,
    actions: [...actions.filter((a) => a !== "edit"), "edit"],
    special: null,
    account: extras?.account ?? null,
    proxy: extras?.proxy ?? null,
  };
  toolSpecs.push(spec);
  const extBadge =
    id === "pi"
      ? h("button", { id: "agent-ext-pi", class: "agent-ext", type: "button", style: "display:none", title: "更新 Pi 扩展(packages;pi update --extensions,即点即更,不更新 pi 本体)" }, ["ext"])
      : null;
  const restartBadge =
    id === "codex"
      ? h("button", { id: "codex-restart-badge", class: "agent-restart-badge", type: "button", style: "display:none", title: "点击重启 ChatGPT" }, ["待重启"])
      : null;
  // 每行是同一套列网格:
  // ① 图标 ② 名字(占剩余宽度) ③ 特殊选项(角标 pi ext / codex 待重启 · 账号模式 · 代理开关,整组靠右)
  // ④ 接入状态 ⑤ 操作(配置/⋯)。
  // 接入状态与操作按钮栏都右对齐(右缘跨行一致);特殊选项在名字与操作栏之间、尽量靠右排列。
  spec.special = h("span", { class: "tool-special" }, [...(extBadge ? [extBadge] : []), ...(restartBadge ? [restartBadge] : [])]);
  const row = h("div", { class: "tool", id: `tool-${id}` }, [
    h("div", { class: "tool-main" }, [
      // ① 安装状态:Agent 品牌图标 + 右下角角标(桌面应用无 CLI 检测,不显示角标)
      installIcon(id, name),
      // ② 名字
      h("span", { class: "tool-name" }, [name]),
      // ③ 特殊选项占位(renderToolActions 填入 角标 / 账号模式 / 代理开关)
      h("span", { class: "tool-opts" }, []),
      // ④ 行内状态小标签:已接入 / 待更新 / 未接入(检测结果由 detectAgentConfigOne 写入)
      h("span", { class: "tool-status checking", id: `tool-status-${id}` }, ["检测中"]),
    ]),
  ]);
  if (restartBadge) {
    restartBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      void promptClientRestart();
    });
  }
  renderToolActions(spec, row);
  return row;
}

function actionBtn(spec: ToolSpec, key: string, label: string): El {
  return h("button", { class: "btn btn-tool", id: `btn-${spec.id}-${key}`, type: "button", title: ACTIONS[key].title }, [label]);
}

/** 按当前视口重排某行的动作区:按钮只创建一次(事件绑定不会丢),跨桶时在
 *  行内网格与「⋯」菜单之间移动同一个元素;列位固定,同类动作跨行纵向对齐。 */
function renderToolActions(spec: ToolSpec, row?: El): void {
  const host = row ?? document.getElementById(`tool-${spec.id}`);
  if (!host || !host.querySelector(".tool-main")) return;

  if (!spec.buttons) {
    spec.buttons = new Map(spec.actions.map((a) => [a, actionBtn(spec, a, ACTIONS[a].label)]));
    spec.menu = h("div", { class: "tool-menu", id: `menu-${spec.id}`, role: "menu" }, []);
    spec.more = h(
      "button",
      { id: `btn-${spec.id}-more`, class: "btn btn-tool btn-more", type: "button", title: "更多操作", "aria-haspopup": "menu", "aria-expanded": "false" },
      ["⋯"],
    );
    spec.grid = h("div", { class: "action-grid" }, []);
    bindToolMenu(spec.more, spec.menu);
    // ③ 特殊选项整组(角标 / 账号模式 / 代理开关;空的不占位)插在名字之后、接入状态之前
    const opts = host.querySelector(".tool-opts") as El | null;
    if (opts) {
      opts.append(
        spec.special ?? h("span", { class: "tool-special" }),
        h("div", { class: "tool-account-cell" }, spec.account ? [spec.account] : []),
        h("div", { class: "tool-proxy-cell" }, spec.proxy ? [spec.proxy] : []),
      );
    }
    // ⑤ 操作按钮列(最右,右对齐)
    (host.querySelector(".tool-main") as El).append(h("div", { class: "tool-actions" }, [spec.grid]));
    host.append(spec.menu);
  }
  const grid = spec.grid!;
  const menu = spec.menu!;
  const more = spec.more!;

  const slots = actionSlots();
  const allowed = new Set(ACTION_SLOTS.slice(0, slots));
  for (const [a, btn] of spec.buttons!) {
    const inline = allowed.has(a) && !MENU_ONLY.has(a);
    const target = inline ? grid : menu;
    if (btn.parentElement !== target) target.append(btn); // 移动节点:保留已绑定的监听器
    btn.classList.toggle("btn-menu", !inline);
    btn.classList.toggle("btn-menu-danger", !inline && MENU_ONLY.has(a));
    btn.textContent = inline ? ACTIONS[a].label : ACTIONS[a].menuLabel;
    if (inline) {
      btn.style.gridColumn = String(ACTION_SLOTS.indexOf(a) + 1);
      btn.style.gridRow = "1"; // 显式行号:移动过 DOM 后稀疏自动放置不会把状态挤到第二行
      btn.removeAttribute("role");
    } else {
      btn.style.gridColumn = "";
      btn.style.gridRow = "";
      btn.setAttribute("role", "menuitem");
    }
  }

  const hasMenu = menu.childElementCount > 0;
  more.style.display = hasMenu ? "" : "none";
  if (hasMenu && more.parentElement !== grid) grid.append(more);
  more.style.gridColumn = String(slots + 1);
  more.style.gridRow = "1";
  grid.style.gridTemplateColumns = `repeat(${slots}, 42px)` + (hasMenu ? " 30px" : "");
}

/** 视口变化后按新的列数重建全部行(未跨桶不重排)。 */
function syncActionSlots(force = false): void {
  const slots = actionSlots();
  if (!force && slots === actionSlotsCurrent) return;
  actionSlotsCurrent = slots;
  closeToolMenus();
  for (const spec of toolSpecs) renderToolActions(spec);
}

/** 关闭所有「⋯」菜单(同一时刻只允许一个展开);焦点在菜单内时归还给触发按钮。 */
function closeToolMenus(): void {
  const open = document.querySelector<HTMLElement>(".tool-menu.open");
  const active = document.activeElement as HTMLElement | null;
  const restore = !!open && (!active || active === document.body || open.contains(active));
  open?.classList.remove("open");
  document.querySelectorAll('.btn-more[aria-expanded="true"]').forEach((b) => b.setAttribute("aria-expanded", "false"));
  if (restore && open?.dataset.trigger) document.getElementById(open.dataset.trigger)?.focus();
}

/** 把「⋯」按钮与菜单绑定:fixed 定位在按钮下方,放不下时上翻,整体钳制在视口内。 */
function bindToolMenu(button: El, menu: El): void {
  menu.dataset.trigger = button.id;
  button.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (!menu.classList.contains("open")) button.click();
      menu.querySelector<HTMLElement>(".btn")?.focus();
    }
  });
  menu.addEventListener("keydown", (ev) => {
    const items = [...menu.querySelectorAll<HTMLElement>(".btn")];
    if (items.length === 0) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "ArrowDown") { ev.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (ev.key === "Home") { ev.preventDefault(); items[0].focus(); }
    else if (ev.key === "End") { ev.preventDefault(); items[items.length - 1].focus(); }
    else if (ev.key === "Escape") { ev.preventDefault(); closeToolMenus(); }
  });
  button.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const willOpen = !menu.classList.contains("open");
    closeToolMenus();
    if (!willOpen) return;
    menu.classList.add("open");
    button.setAttribute("aria-expanded", "true");
    const br = button.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    let left = br.right - mr.width;
    if (left + mr.width > window.innerWidth - 8) left = window.innerWidth - mr.width - 8;
    let top = br.bottom + 4;
    if (top + mr.height > window.innerHeight - 8) top = br.top - mr.height - 4;
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    // 键盘打开(detail=0)时把焦点移进菜单;鼠标打开保持原焦点
    if (ev.detail === 0) menu.querySelector<HTMLElement>(".btn")?.focus();
  });
}

/** 检测单个 agent CLI 并更新徽标。 */
async function detectOne(tool: string): Promise<void> {
  const info = AGENT_CLIS[tool];
  if (!info) return;
  const dot = document.getElementById(`agent-dot-${tool}`);
  if (!dot) return;
  const btn = document.getElementById(`agent-btn-${tool}`);
  dot.classList.add("checking");
  dot.classList.remove("installed", "missing");
  dot.title = "检测安装中…";
  btn?.setAttribute("aria-label", `${info.bin}:检测中`);
  try {
    const p = await flows.detectAgentCli(tool);
    dot.classList.remove("checking");
    if (p) {
      dot.classList.add("installed");
      dot.title = `已检测到 ${info.bin}: ${p}(点击重新检测)`;
      btn?.setAttribute("aria-label", `${info.bin}:已安装(点击管理)`);
    } else {
      dot.classList.add("missing");
      dot.title = `未检测到 ${info.bin}(已检查 PATH 与常见安装目录;点击重新检测)${info.note ? `;${info.note}` : ""}`;
      btn?.setAttribute("aria-label", `${info.bin}:未安装(点击安装)`);
    }
  } catch {
    dot.classList.remove("checking");
    dot.classList.add("missing");
    dot.title = "安装检测失败(点击重新检测)";
  }
}

/** 启动后异步检测各 agent CLI 安装情况(不阻塞渲染,只更新工具卡片的安装徽标)。 */
async function detectAgents(): Promise<void> {
  for (const tool of Object.keys(AGENT_CLIS)) {
    const btn = document.getElementById(`agent-btn-${tool}`);
    btn?.addEventListener("click", () => void onInstallIconClick(tool)); // 点击:升级/安装/重检
    void detectOne(tool);
  }
  document.getElementById("agent-ext-pi")?.addEventListener("click", () => void onPiExtensionsClick()); // Pi 扩展角标:即点即更
}

// ---------------------------------------------------------------------------
// agent 升级/安装:检查可升级状态、图标切换、安装方式选择、批量升级、流式日志
// ---------------------------------------------------------------------------

const updStatus = new Map<string, bridge.AgentUpdateStatus>();
let updating = false;

/** 检查各 agent 的可升级状态(复用安装检测定位二进制,再由 Rust 端比对版本)。 */
async function checkAgentUpdates(): Promise<void> {
  const entries: bridge.AgentUpdateEntry[] = [];
  for (const tool of Object.keys(AGENT_CLIS)) {
    entries.push({ name: tool, path: await flows.detectAgentCli(tool) });
  }
  let list: bridge.AgentUpdateStatus[];
  try {
    list = await bridge.agentCheck(entries);
  } catch {
    return; // 检查失败保持现状
  }
  updStatus.clear();
  for (const s of list) updStatus.set(s.name, s);
  syncUpgradeIcons();
}

/** 按可升级状态切换安装角标:可升级→橙色 ↑;未安装→灰色圆点(点击安装);已安装最新→绿色圆点。 */
function syncUpgradeIcons(): void {
  let updatable: string[] = [];
  for (const [tool, s] of updStatus) {
    const el = document.getElementById(`agent-dot-${tool}`);
    if (!el) continue;
    el.classList.remove("updating");
    // Pi 扩展角标:仅已安装 pi 时可见(即点即更,不做版本检测)
    if (tool === "pi") {
      const extBtn = document.getElementById("agent-ext-pi");
      if (extBtn) extBtn.style.display = s.installed ? "" : "none";
    }
    if (s.updateAvailable) {
      updatable.push(tool);
      el.classList.add("update-available");
      el.classList.remove("installed", "missing", "checking");
      el.title = `${s.label} 有新版本:${s.version ?? "?"} → ${s.latest ?? "?"}(安装方式:${s.manager ?? "未知"};点击升级)`;
    } else if (!s.installed) {
      el.classList.add("missing");
      el.classList.remove("installed", "checking", "update-available");
      el.title = `未安装 ${AGENT_CLIS[tool].bin}(点击选择官方方式安装)`;
    } else {
      el.classList.add("installed");
      el.classList.remove("missing", "checking", "update-available");
      el.title = `已检测到 ${AGENT_CLIS[tool].bin}: v${s.version ?? "?"}(点击重新检测)`;
    }
  }
  const batchBtn = document.getElementById("btn-upgrade-all");
  if (batchBtn) {
    batchBtn.classList.remove("updating");
    batchBtn.classList.toggle("show", updatable.length > 0);
    batchBtn.title = `升级全部(${updatable.length} 个可升级)`;
  }
}

/** 升级/安装进行中:目标图标与批量按钮进入 loading 脉冲状态。 */
function setUpdatingIcons(tools: string[], on: boolean): void {
  for (const t of tools) {
    document.getElementById(`agent-dot-${t}`)?.classList.toggle("updating", on);
  }
  const batchBtn = document.getElementById("btn-upgrade-all");
  batchBtn?.classList.toggle("updating", on);
  if (batchBtn && on) batchBtn.title = "升级中…";
}

/** 安装图标点击:可升级→确认升级;未安装→选择官方方式安装;否则重检。 */
async function onInstallIconClick(tool: string): Promise<void> {
  if (updating) {
    notify("升级/安装进行中,请稍候", "info");
    return;
  }
  const s = updStatus.get(tool);
  if (s?.updateAvailable) {
    confirmDialog(
      {
        title: `升级 ${s.label}？`,
        bullets: [`版本 ${s.version ?? "?"} → ${s.latest ?? "?"}`, `按现有安装方式：${s.manager ?? "未知"}`],
        note: "过程日志可在右上角「设置 → 运行日志」查看",
      },
      () => {
      void runUpgrade([tool]);
    });
    return;
  }
  if (s && !s.installed) {
    openInstallModal(tool, s.installMethods);
    return;
  }
  await detectOne(tool);
  await checkAgentUpdates();
  const after = updStatus.get(tool);
  if (after?.installed) {
    notify(`${after.label} 已是最新 (v${after.version ?? "?"},最新 ${after.latest ?? "?"})`, "info");
  }
}

/** 未安装时弹安装方式选择(多种方式)或直接确认(单一方式)。 */
function openInstallModal(tool: string, methods: bridge.InstallMethod[]): void {
  const bin = AGENT_CLIS[tool].bin;
  if (methods.length === 1) {
    const m = methods[0];
    confirmDialog(
      { title: `安装 ${bin}？`, bullets: [`将执行：${m.command}`], note: "过程日志可在右上角「设置 → 运行日志」查看" },
      () => {
      void runInstall(tool, m.id);
    });
    return;
  }
  clearOverlays();
  const overlay = h("div", { class: "modal-overlay" }, []);
  const modal = h("div", { class: "modal modal-sm" }, [
    h("h3", {}, [`安装 ${bin}`]),
    h("div", { class: "modal-sub" }, ["选择官方安装方式；执行过程可在右上角「设置 → 运行日志」查看"]),
  ]);
  const list = h("div", { class: "modal-list" }, []);
  for (const m of methods) {
    const row = h("button", { class: "modal-row", type: "button" }, [
      h("span", { class: "modal-label" }, [m.label]),
      h("span", { class: "modal-name" }, [m.command]),
    ]);
    row.addEventListener("click", () => {
      overlay.remove();
      void runInstall(tool, m.id);
    });
    list.append(row);
  }
  modal.append(list);
  const cancel = h("button", { class: "btn btn-ghost" }, ["取消"]);
  cancel.addEventListener("click", () => overlay.remove());
  modal.append(h("div", { class: "modal-footer" }, [cancel]));
  overlay.append(modal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.append(overlay);
}

/** 批量/单个升级:顺序执行,日志事件实时写入日志面板,完成后重检。
 * 升级行为不改变日志面板高度(展开/收起由用户手动控制)。 */
async function runUpgrade(tools: string[]): Promise<void> {
  if (updating) return;
  updating = true;
  setUpdatingIcons(tools, true);
  const entries: bridge.AgentUpdateEntry[] = tools.map((t) => ({ name: t, path: updStatus.get(t)?.path ?? null }));
  try {
    await bridge.agentUpdate(entries);
    notify("升级任务完成（详情见「设置 → 运行日志」）", "info");
  } catch (e) {
    notify(`升级失败: ${e}`, "error");
  }
  updating = false;
  setUpdatingIcons(tools, false);
  await checkAgentUpdates();
}

/** Pi 扩展角标点击:确认后即点即更(pi update --extensions,无需检测,不更新 pi 本体)。 */
async function onPiExtensionsClick(): Promise<void> {
  if (updating) {
    notify("升级/安装进行中,请稍候", "info");
    return;
  }
  const s = updStatus.get("pi");
  const piPath = s?.path ?? (await flows.detectAgentCli("pi"));
  if (!piPath) {
    notify("未检测到 pi,请先安装 pi", "error");
    return;
  }
  confirmDialog(
    { title: "更新 Pi 扩展（packages）？", bullets: ["将执行：pi update --extensions", "不更新 pi 本体"], note: "过程日志可在右上角「设置 → 运行日志」查看" },
    () => {
    void runPiExtensionsUpdate(piPath);
  });
}

/** 执行 pi update --extensions:角标进入 loading 脉冲,完成后重检。 */
async function runPiExtensionsUpdate(piPath: string): Promise<void> {
  if (updating) return;
  updating = true;
  const badge = document.getElementById("agent-ext-pi");
  badge?.classList.add("updating");
  badge?.setAttribute("disabled", "disabled");
  try {
    await bridge.piExtensionsUpdate(piPath);
    notify("Pi 扩展更新完成（详情见「设置 → 运行日志」）", "info");
  } catch (e) {
    notify(`Pi 扩展更新失败: ${e}`, "error");
  }
  updating = false;
  badge?.classList.remove("updating");
  badge?.removeAttribute("disabled");
  await checkAgentUpdates();
}

/** 按官方方式安装:日志实时写入,完成后重检安装与升级状态。 */
async function runInstall(tool: string, methodId: string): Promise<void> {
  if (updating) return;
  updating = true;
  setUpdatingIcons([tool], true);
  try {
    await bridge.agentInstall(tool, methodId);
    notify("安装完成,正在重新检测…", "info");
  } catch (e) {
    notify(`安装失败: ${e}`, "error");
  }
  updating = false;
  setUpdatingIcons([tool], false);
  await detectOne(tool);
  await checkAgentUpdates();
}

// ---------------------------------------------------------------------------
// 新手引导条:未完成接入流程时显示,完成后自动消失;× 可关闭(本次会话)
// ---------------------------------------------------------------------------

let guideDismissed = false;

// ---------------------------------------------------------------------------
// 卡片蒙层锁定:「模型列表」「工具接入」在网关连接成功前置灰不可交互
// ---------------------------------------------------------------------------

let gatewayConnected = false;

/** 按连接状态锁定/解锁卡片蒙层。 */
function syncCardLock(): void {
  const locked = !gatewayConnected;
  document.querySelectorAll(".card-lockable").forEach((el) => el.classList.toggle("locked", locked));
}

/** 按当前状态更新引导条:只依据是否配置了 Base URL 与 API Key,未配置则显示。 */
function syncOnboarding(): void {
  const banner = document.getElementById("guide-banner");
  readFields();
  const gatewayReady = Boolean(config.baseUrl && config.apiKey);
  if (banner) {
    if (guideDismissed || gatewayReady) {
      banner.style.display = "none";
    } else {
      const text = banner.querySelector(".guide-text") as El;
      text.textContent = "开始使用:在「连接管理」填写 Base URL 与 API Key → 点「保存」→ 点任意 Agent 的「配置」写入";
      banner.style.display = "flex";
    }
  }
  syncCardLock();
}

/** 检测单个 agent 的配置一致性:状态详情在左侧卡片显示;这里只把「配置」按钮在待更新时高亮。 */
async function detectAgentConfigOne(tool: string): Promise<void> {
  readFields();
  const cfgBtn = document.getElementById(`btn-${tool}-config`);
  cfgBtn?.classList.remove("primary");
  try {
    const r = await flows.detectAgentConfig(tool, config);
    if (r.state === "stale") cfgBtn?.classList.add("primary");
    const pill = document.getElementById(`tool-status-${tool}`);
    if (pill) {
      const official = r.mode === "official";
      const cls = official ? "official" : r.state; // ok / stale / missing
      pill.classList.remove("checking", "ok", "stale", "missing", "official");
      pill.classList.add(cls);
      pill.textContent = official ? "官方账号" : r.state === "ok" ? "已接入" : r.state === "stale" ? "待更新" : "未接入";
      pill.title = official
        ? "Codex 当前为官方账号模式(点行内「自建网关 / 官方账号」可切换)"
        : r.state === "ok"
          ? "与当前网关一致" + (r.note ? ` · ${r.note}` : "")
          : r.state === "stale"
            ? "配置与当前连接不一致,点「配置」更新" + (r.note ? ` · ${r.note}` : "")
            : "尚未写入该 Agent 的配置,点「配置」写入";
    }
  } catch {
    // 检测失败不改变按钮状态
  }
  syncOnboarding();
}

/** 启动后异步检测各 agent 的配置一致性(结果只影响「配置」按钮高亮;详情见左侧卡片)。 */
async function detectAgentConfigs(): Promise<void> {
  for (const tool of [...Object.keys(AGENT_CLIS), ...DESKTOP_TOOLS]) void detectAgentConfigOne(tool);
  void pushDebugAgents();
  for (const kind of ["search", "image"] as const) void detectMcpAll(kind); // 切换连接后两条 MCP 条目同样会过期,跟着刷新
}

/** 可在弹窗里“设为当前”的工具(有明确 active 选择器)。 */
const INVENTORY_ACTIVE_SWITCH = new Set(["codex", "reasonix", "dsh", "pi", "opencode", "hermes"]);

function inventoryBadge(text: string, kind: "active" | "app" | "dup" | "warn" | "muted" | "key"): El {
  return h("span", { class: `inventory-badge inventory-badge-${kind}` }, [text]);
}

function inventoryStatus(inv: AgentInventory): { text: string; kind: "ok" | "warn" | "missing" } {
  if (inv.entries.length === 0) return { text: "未配置", kind: "missing" };
  const active = inv.entries.find((e) => e.active);
  if (inv.activeName && !active) return { text: "当前 provider 未找到", kind: "warn" };
  if (active && !active.matchesCurrent) return { text: "当前使用其它凭据", kind: "warn" };
  if (inv.duplicateCount > 1) return { text: `${inv.duplicateCount} 个同凭据`, kind: "warn" };
  if (inv.duplicateCount === 1) return { text: "已一致", kind: "ok" };
  return { text: "未匹配当前网关", kind: "missing" };
}

/** 方案 B:接入详情弹窗。只读检测;清理/切换必须二次确认并备份。 */
function openInventoryModal(): void {
  readFields();
  if (!config.baseUrl || !config.apiKey) {
    notify("请先填写并保存网关 Base URL 与 API Key,再查看接入详情", "error");
    return;
  }
  clearOverlays();
  let inventories: AgentInventory[] = [];
  const selections = new Map<string, Set<string>>();

  const overlay = h("div", { class: "modal-overlay" }, []);
  const modal = h("div", { class: "modal inventory-modal" }, []);
  const summary = h("div", { class: "inventory-summary" }, ["检测中…"]);
  const list = h("div", { class: "inventory-list" }, []);
  const refreshBtn = h("button", { class: "btn btn-tool", type: "button" }, ["全部重检"]);
  const closeBtn = h("button", { class: "btn btn-tool", type: "button" }, ["关闭"]);
  modal.append(
    h("h3", {}, ["接入详情"]),
    h("div", { class: "modal-sub" }, [`当前网关: ${config.baseUrl} · Key ${maskToken(config.apiKey)}。只读检测；清理/切换前会确认并备份`]),
    summary,
    list,
    h("div", { class: "modal-footer" }, [refreshBtn, closeBtn]),
  );
  overlay.append(modal);
  document.body.append(overlay);
  document.body.classList.add("modal-open");

  const close = (): void => {
    overlay.remove();
    document.body.classList.remove("modal-open");
  };
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  refreshBtn.addEventListener("click", () => void load());

  async function load(): Promise<void> {
    summary.textContent = "检测中…";
    list.replaceChildren(h("div", { class: "log-empty" }, ["正在读取各 Agent 配置…"]));
    try {
      inventories = await flows.agentInventories(config);
    } catch (e) {
      summary.textContent = "检测失败";
      list.replaceChildren(h("div", { class: "log-empty" }, [`检测失败: ${e}`]));
      return;
    }
    summary.textContent = `${inventories.filter((i) => i.duplicateCount > 1).length} 个 Agent 存在同凭据多 provider；勾选后可清理（只删同 baseUrl+Key、非当前、非本 app 名称的条目）`;
    render();
  }

  function entryRow(inv: AgentInventory, e: ProviderEntry): El {
    const row = h("div", { class: "inventory-entry" }, []);
    const cb = h("input", { type: "checkbox" });
    const sel = selections.get(inv.tool) ?? new Set<string>();
    cb.checked = sel.has(e.name);
    cb.disabled = !e.removable;
    cb.title = e.removable ? "选中后点「清理选中」删除该 provider（会先备份）" : e.reason ?? "不可删除";
    cb.addEventListener("change", () => {
      const s = selections.get(inv.tool) ?? new Set<string>();
      if (cb.checked) s.add(e.name);
      else s.delete(e.name);
      selections.set(inv.tool, s);
      const btn = document.getElementById(`inventory-cleanup-${inv.tool}`) as HTMLButtonElement | null;
      if (btn) {
        btn.textContent = `清理选中 (${s.size})`;
        btn.disabled = s.size === 0;
      }
    });
    row.append(cb, h("span", { class: "inventory-entry-name" }, [e.name]));
    row.append(h("span", { class: "inventory-entry-url" }, [e.baseUrl ?? "(未读到 baseUrl)"]));
    // 徽标只保留能改变判断的:一致/同凭据由「当前使用」「本 app 名称」隐含,不再重复
    if (e.apiKey === null) row.append(inventoryBadge("Key 未读到", "key"));
    else if (!e.matchesCurrent) row.append(inventoryBadge("Key 不一致", "key"));
    if (e.active) row.append(inventoryBadge("当前使用", "active"));
    if (e.appName) row.append(inventoryBadge("本 app 名称", "app"));
    else if (e.matchesCurrent) row.append(inventoryBadge("同凭据", "dup"));
    if (e.refs !== null && e.refs > 0) row.append(inventoryBadge(`引用 ${e.refs}`, "warn"));
    if (e.modelCount !== null) row.append(inventoryBadge(`模型 ${e.modelCount}`, "muted"));
    if (!e.removable && e.reason) row.append(h("span", { class: "inventory-note" }, [e.reason]));
    return row;
  }

  function render(): void {
    list.replaceChildren();
    const sorted = [...inventories].sort((a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" }));
    for (const inv of sorted) {
      const selSet = selections.get(inv.tool);
      if (selSet) {
        for (const n of [...selSet]) {
          if (!inv.entries.some((e) => e.name === n && e.removable)) selSet.delete(n);
        }
      }
      const card = h("div", { class: "inventory-agent" }, []);
      const st = inventoryStatus(inv);
      card.append(
        h("div", { class: "inventory-head" }, [
          h("div", {}, [
            h("div", { class: "inventory-title" }, [
              h("span", { class: "inventory-title-logo" }, [agentLogoEl(inv.tool)]),
              h("strong", {}, [inv.label]),
            ]),
            h("div", { class: "inventory-path" }, [inv.configPaths.length > 0 ? inv.configPaths.join(" · ") : "(无配置文件)"]),
          ]),
          inventoryBadge(st.text, st.kind === "ok" ? "app" : st.kind === "warn" ? "warn" : "key"),
        ]),
      );

      const active = inv.entries.find((e) => e.active);
      card.append(
        h("div", { class: "inventory-line" }, [
          `当前使用: ${inv.activeName ?? "无显式选择"}`,
          ...(active ? [` · ${active.baseUrl ?? "(未读到 baseUrl)"}`, ` · Key ${active.apiKey === null ? "未读到" : active.matchesCurrent ? "一致" : "不一致"}`] : []),
        ]),
      );
      const app = inv.entries.find((e) => e.appName);
      const appLabel = inv.tool === "workbuddy" || inv.tool === "codebuddy" ? config.displayName || config.provider : config.provider;
      // 已写入时下方的条目徽标已标明「本 app 名称」,不再单独占一行;Claude 只有一组 env,没有 provider 名可比
      if (!app && inv.tool !== "claude") {
        card.append(
          h("div", { class: "inventory-line" }, [
            `本 app 名称: ${appLabel}（未写入）`,
            ...(inv.expectedBaseUrl ? [` · 期望 baseUrl: ${inv.expectedBaseUrl}`] : []),
          ]),
        );
      }
      if (inv.entries.length > 0) {
        const same = inv.entries.filter((e) => e.matchesCurrent);
        if (same.length > 1) card.append(h("div", { class: "inventory-line inventory-warn" }, [`⚠ ${same.length} 个同凭据 provider`]));
        else if (same.length === 0) card.append(h("div", { class: "inventory-line inventory-muted" }, ["未发现与当前网关同凭据的 provider"]));
        const rows = h("div", { class: "inventory-entries" }, []);
        for (const e of inv.entries) rows.append(entryRow(inv, e));
        card.append(rows);
      } else {
        card.append(h("div", { class: "inventory-line inventory-muted" }, ["未检测到 provider"]));
      }
      if (inv.note) card.append(h("div", { class: "inventory-note" }, [inv.note]));

      const actions = h("div", { class: "inventory-actions" }, []);
      const cfgBtn = h("button", { class: "btn btn-tool", type: "button", title: "走该工具原有的配置流程" }, ["重配"]);
      cfgBtn.addEventListener("click", () => {
        close();
        document.getElementById(`btn-${inv.tool}-config`)?.click();
      });
      actions.append(cfgBtn);

      if (app && app.matchesCurrent && !app.active && INVENTORY_ACTIVE_SWITCH.has(inv.tool)) {
        const setBtn = h("button", { class: "btn btn-tool", type: "button", title: `把 ${appLabel} 设为当前 provider（只改选择器）` }, [`将 ${appLabel} 设为当前`]);
        setBtn.addEventListener("click", () =>
          void run(`设为当前(${inv.label})`, async () => {
            const r = await flows.setActiveAgentProvider(inv.tool, config.provider, config);
            log(r.lines);
            notify(`已将 ${inv.label} 的当前 provider 设为 ${appLabel}`, "info");
            void detectAgentConfigOne(inv.tool);
            await load();
          }),
        );
        actions.append(setBtn);
      }

      const sel = selections.get(inv.tool) ?? new Set<string>();
      const cleanupBtn = h("button", { id: `inventory-cleanup-${inv.tool}`, class: "btn btn-tool", type: "button" }, [`清理选中 (${sel.size})`]);
      cleanupBtn.disabled = sel.size === 0;
      cleanupBtn.addEventListener("click", () => {
        const names = [...(selections.get(inv.tool) ?? new Set<string>())];
        if (names.length === 0) return;
        confirmDialog(
          {
            title: `从「${inv.label}」删除 provider？`,
            bullets: [
              `将删除：${names.join("、")}`,
              "只删与当前网关 baseUrl + Key 完全一致、且未被引用的条目",
              "删除前会备份",
            ],
            note: inv.configPaths.join(" · ") || "未找到配置文件",
          },
          () => {
            void run(`清理(${inv.label})`, async () => {
              const r = await flows.cleanupAgentProviders(inv.tool, names, config);
              log(r.lines);
              notify(`已清理 ${inv.label}: ${names.join(", ")}`, "info");
              selections.delete(inv.tool);
              void detectAgentConfigOne(inv.tool);
              await load();
            });
          },
        );
      });
      actions.append(cleanupBtn);
      card.append(actions);
      list.append(card);
    }
  }

  void load();
}

// ---------------------------------------------------------------------------
// 交互
// ---------------------------------------------------------------------------

/** 表单当前编辑的连接 id;空则回到激活连接。 */
let editingProfileId = "";

function profileHost(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

function editingProfile(): appcfg.GatewayProfile | undefined {
  return config.profiles.find((p) => p.id === editingProfileId) ?? appcfg.activeProfile(config);
}

/** 读表单 → 写进「正在编辑」的 profile;若它正是当前连接,同步顶层视图。 */
function readFields(): void {
  const provider = ($("input-provider") as HTMLInputElement).value.trim() || "axon";
  const displayName = ($("input-display") as HTMLInputElement).value.trim();
  const baseUrl = ($("input-base") as HTMLInputElement).value.trim();
  const apiKey = ($("input-key") as HTMLInputElement).value.trim();
  const anthropicBaseUrl = ($("input-anthropic") as HTMLInputElement).value.trim();
  const chatgptBaseUrl = ($("input-chatgpt") as HTMLInputElement).value.trim();
  const p = editingProfile();
  if (p) {
    p.provider = provider;
    p.displayName = displayName;
    p.baseUrl = baseUrl;
    p.apiKey = apiKey;
    p.anthropicBaseUrl = anthropicBaseUrl;
    p.chatgptBaseUrl = chatgptBaseUrl;
    editingProfileId = p.id;
  }
  if (!p || p.id === config.activeProfileId) {
    config.provider = provider;
    config.displayName = displayName;
    config.baseUrl = baseUrl;
    config.apiKey = apiKey;
    config.anthropicBaseUrl = anthropicBaseUrl;
    config.chatgptBaseUrl = chatgptBaseUrl;
  }
  config.excludeDoubao = ($("chk-exclude-doubao") as HTMLInputElement).checked;
}

/** 必填校验:一套能用的连接至少要有 Provider 名、Base URL、API Key。
 *  配置名可留空,保存时回落为 Provider 名(见 readFormInto)。 */
type FormError = { id: string; label: string };

function validateForm(): FormError[] {
  const provider = ($("input-provider") as HTMLInputElement).value.trim();
  const base = ($("input-base") as HTMLInputElement).value.trim();
  const key = ($("input-key") as HTMLInputElement).value.trim();
  const chatgptBase = ($("input-chatgpt") as HTMLInputElement).value.trim();
  const errs: FormError[] = [];
  if (!provider) errs.push({ id: "input-provider", label: "Provider 名" });
  if (!base) errs.push({ id: "input-base", label: "Base URL" });
  else if (!/^https?:\/\/[^\s]+$/i.test(base)) errs.push({ id: "input-base", label: "Base URL 格式(http:// 或 https://)" });
  if (!key) errs.push({ id: "input-key", label: "API Key" });
  if (chatgptBase && !/^https?:\/\/[^\s]+$/i.test(chatgptBase)) {
    errs.push({ id: "input-chatgpt", label: "ChatGPT 兼容端点格式(http:// 或 https://)" });
  }
  return errs;
}

function clearFormErrors(): void {
  document.querySelectorAll(".conn-panel .input.invalid").forEach((el) => {
    el.classList.remove("invalid");
    el.removeAttribute("aria-invalid");
  });
}

/** 标红缺失字段、聚焦第一个,并说明缺什么(不写盘)。 */
function showFormErrors(errs: FormError[]): void {
  clearFormErrors();
  for (const e of errs) {
    const el = document.getElementById(e.id);
    if (!el) continue;
    el.classList.add("invalid");
    el.setAttribute("aria-invalid", "true");
    const details = el.closest("details.endpoint-section") as HTMLDetailsElement | null;
    if (details) details.open = true;
  }
  document.getElementById(errs[0]?.id ?? "")?.focus();
  notify(`请先补全必填项:${errs.map((e) => e.label).join("、")}`, "error");
}

function fillFormFromProfile(p: appcfg.GatewayProfile): void {
  ($("input-provider") as HTMLInputElement).value = p.provider;
  ($("input-display") as HTMLInputElement).value = p.displayName;
  ($("input-base") as HTMLInputElement).value = p.baseUrl;
  ($("input-key") as HTMLInputElement).value = p.apiKey;
  ($("input-anthropic") as HTMLInputElement).value = p.anthropicBaseUrl ?? "";
  ($("input-chatgpt") as HTMLInputElement).value = p.chatgptBaseUrl ?? "";
  ($("chk-exclude-doubao") as HTMLInputElement).checked = config.excludeDoubao;
  syncDisplayPlaceholder();
  updateEndpointDot("input-anthropic");
  updateEndpointDot("input-chatgpt");
  syncCodexAccountToggle();
}

/** 把激活连接填进表单(启动加载共用)。 */
function fillForm(cfg: bridge.AppConfig): void {
  editingProfileId = cfg.activeProfileId;
  const p = appcfg.activeProfile(cfg);
  if (p) fillFormFromProfile(p);
}

/** 保存配置;provider 名顺带记进 knownProviders(改名后仍能认出并清理自家残留)。 */
async function persistConfig(): Promise<string> {
  config = appcfg.rememberProvider(config);
  config = appcfg.syncActiveProfile(config); // 顶层视图 → profiles(内存同步,后续 applyProfile 不回退)
  return await bridge.saveAppConfig(config);
}

/** 拉取模型列表并持久化(启动、测试连接、保存后调用)。 */
async function refreshModelsForActive(): Promise<string[] | null> {
  try {
    await fetchAndRenderModels();
  } catch (e) {
    notify(`拉取模型失败: ${e}`, "error");
    return null;
  }
  await persistConfig().catch(() => {});
  const ids = flows.filterDoubao(readModelIds(), config.excludeDoubao);
  if (ids.length === 0) {
    notify("该网关过滤后模型列表为空,无法写入工具", "error");
    return null;
  }
  return ids;
}

/** 当前勾选的模型 id(顺序跟 modelRows 一致);config.selectedModels 未设置 = 全选。 */
function isModelSelected(id: string): boolean {
  return !config.selectedModels || config.selectedModels.includes(id);
}

function readModelIds(): string[] {
  return modelRows.filter((r) => isModelSelected(r.id)).map((r) => r.id);
}

/** 各 Agent 的配置状态原始输出(左侧状态区与状态弹窗同源)。 */
function agentStatusLoader(tool: string): () => Promise<string[]> {
  switch (tool) {
    case "claude": return () => flows.claudeStatus();
    case "codex": return () => flows.codexStatus(config);
    case "reasonix": return () => flows.reasonixStatus(config);
    case "dsh": return () => flows.dshStatus(config);
    case "grok": return () => flows.grokStatus(config);
    case "workbuddy": return () => flows.buddyStatus("workbuddy", config);
    case "codebuddy": return () => flows.buddyStatus("codebuddy", config);
    case "hermes": return () => flows.hermesStatus(config);
    case "pi": return () => flows.piStatus(config);
    case "omp": return () => flows.ompStatus(config);
    case "opencode": return () => flows.opencodeStatus(config);
    default: return async () => [`${tool}: 暂无状态检测`];
  }
}

// ---------------------------------------------------------------------------
// Agent 配置详情弹窗:配置状态 + 已配置模型(可增删改草稿后保存)
// 右侧 Agent 行本身不响应点击;点行尾「⋯」菜单里的「详情」打开此弹窗
// ---------------------------------------------------------------------------

let detailOverlay: El | null = null;

/** 打开某 Agent 的配置详情弹窗:先出骨架,再并行读取模型 / 状态 / 一致性。 */
async function openAgentDetail(tool: string, name: string): Promise<void> {
  clearOverlays();
  readFields(); // 状态/端点比对用当前表单的连接信息
  focusedAgent = { tool, name };
  focusedModels = [];
  focusedDraft = [];
  focusedEditable = false;
  focusedReason = "";
  focusedLoading = true;
  focusedSaving = false;
  focusedStatusLines = null;
  focusedStatusCheck = null;
  focusedStatusLoading = true;
  focusedStatusError = "";
  focusedEditing = null;

  const overlay = h("div", { class: "modal-overlay" }, []);
  const body = h("div", { class: "agent-detail-body", id: "agent-detail-body" }, []);
  const editBtn = h("button", { class: "btn btn-ghost", type: "button", title: "打开该 Agent 的配置文件编辑器" }, ["编辑配置文件"]);
  const closeBtn = h("button", { class: "btn btn-ghost", type: "button" }, ["关闭"]);
  const modal = h("div", { class: "modal agent-detail-modal" }, [
    h("h3", { class: "agent-detail-title" }, [
      h("span", { class: "agent-detail-title-logo" }, [agentLogoEl(tool)]),
      `${name} · 配置详情`,
    ]),
    body,
    h("div", { class: "modal-footer" }, [editBtn, closeBtn]),
  ]);
  overlay.append(modal);
  document.body.append(overlay);
  detailOverlay = overlay;
  const close = (): void => {
    if (detailOverlay !== overlay) return;
    detailOverlay = null;
    focusToken++;
    focusedAgent = null;
    overlay.remove();
  };
  closeBtn.addEventListener("click", close);
  overlayDismissers.set(overlay, close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  editBtn.addEventListener("click", () => {
    close();
    void openAgentEditor(tool, name);
  });

  renderAgentDetail();
  await loadAgentDetail(focusedAgent);
}

/** 读取该 Agent 的已配置模型 + 状态 + 一致性,写进 focused* 状态并重绘弹窗。 */
async function loadAgentDetail(f: FocusedAgent): Promise<void> {
  const token = ++focusToken;
  focusedLoading = true;
  focusedStatusLoading = true;
  renderAgentDetail();
  const [modelsRes, statusRes, checkRes] = await Promise.allSettled([
    flows.agentModels(f.tool, config),
    agentStatusLoader(f.tool)(),
    flows.detectAgentConfig(f.tool, config),
  ]);
  if (token !== focusToken || !focusedAgent) return;
  focusedLoading = false;
  focusedStatusLoading = false;
  if (modelsRes.status === "fulfilled") {
    focusedModels = modelsRes.value.ids;
    focusedDraft = modelsRes.value.ids.map((m) => m.id);
    focusedEditable = modelsRes.value.editable;
    focusedReason = modelsRes.value.reason ?? "";
  }
  if (statusRes.status === "fulfilled") focusedStatusLines = statusRes.value;
  else focusedStatusError = String(statusRes.reason);
  if (checkRes.status === "fulfilled") focusedStatusCheck = checkRes.value;
  renderAgentDetail();
}

/** 只重读配置状态(不动草稿)。 */
async function reloadFocusStatus(): Promise<void> {
  const f = focusedAgent;
  if (!f) return;
  const token = focusToken;
  focusedStatusLoading = true;
  focusedStatusError = "";
  renderAgentDetail();
  const [statusRes, checkRes] = await Promise.allSettled([agentStatusLoader(f.tool)(), flows.detectAgentConfig(f.tool, config)]);
  if (token !== focusToken || focusedAgent?.tool !== f.tool) return;
  focusedStatusLoading = false;
  if (statusRes.status === "fulfilled") focusedStatusLines = statusRes.value;
  else focusedStatusError = String(statusRes.reason);
  if (checkRes.status === "fulfilled") focusedStatusCheck = checkRes.value;
  renderAgentDetail();
}

/** 重绘配置详情弹窗(弹窗没开时什么都不做)。 */
function renderAgentDetail(): void {
  const host = document.getElementById("agent-detail-body");
  if (!host || !focusedAgent) return;
  host.replaceChildren(agentDetailEl(focusedAgent));
}

function focusedDirty(): boolean {
  if (focusedDraft.length !== focusedModels.length) return true;
  return focusedDraft.some((id, i) => id !== focusedModels[i].id);
}

/** 状态区:结论 + 关键端点(详细状态 / 原始输出折叠);下面是已配置模型工具条。 */
function agentPanelEl(focused: FocusedAgent): El {
  const panel = h("div", { class: "agent-panel-inner" }, []);
  const status = h("div", { class: "agent-status" }, []);
  const refresh = h("button", { class: "btn btn-tool agent-panel-refresh", type: "button", title: "重新检测配置状态" }, ["刷新"]);
  refresh.addEventListener("click", () => void reloadFocusStatus());
  status.append(h("div", { class: "agent-panel-head" }, [h("span", { class: "agent-panel-title" }, ["配置状态"]), refresh]));
  if (focusedStatusLoading) {
    status.append(h("div", { class: "log-empty" }, ["读取配置状态…"]));
  } else if (focusedStatusError) {
    status.append(h("div", { class: "log-empty" }, [`读取失败: ${focusedStatusError}`]));
  } else {
    if (focusedStatusCheck) status.append(statusSummary(focused.tool, focusedStatusCheck));
    if (focusedStatusLines) {
      status.append(
        h("details", { class: "agent-status-detail" }, [h("summary", {}, ["详细状态"]), statusRowsEl(parseStatusLines(focusedStatusLines))]),
      );
      status.append(
        h("details", { class: "status-raw" }, [h("summary", {}, ["原始输出"]), h("pre", {}, [focusedStatusLines.join("\n")])]),
      );
    }
  }
  panel.append(status);
  panel.append(h("div", { class: "agent-divider" }));

  const dirty = focusedDirty();
  const head = h("div", { class: "agent-models-head" }, [
    h("div", { class: "agent-models-title" }, [h("span", {}, ["已配置模型"]), h("span", { class: "hint" }, [`${focusedDraft.length} 个`])]),
  ]);
  if (focusedEditable) {
    const input = h("input", { class: "input model-add-input", type: "text", placeholder: "输入模型 id,回车添加" });
    input.setAttribute("aria-label", "添加模型");
    const commitAdd = (): void => {
      const id = input.value.trim();
      if (!id) return;
      if (focusedDraft.includes(id)) {
        notify(`模型 ${id} 已在列表中`, "error");
        return;
      }
      focusedDraft = [...focusedDraft, id];
      focusedEditing = null;
      renderAgentDetail();
      document.querySelector<HTMLInputElement>(".model-add-input")?.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitAdd();
      }
    });
    const add = h("button", { class: "btn btn-tool", type: "button", title: "加入草稿(点「保存」后写入配置)" }, ["添加"]);
    add.addEventListener("click", commitAdd);
    const reset = h("button", { class: "btn btn-tool", type: "button", title: "放弃未保存的修改" }, ["撤销"]);
    reset.disabled = !dirty;
    reset.addEventListener("click", () => {
      focusedDraft = focusedModels.map((m) => m.id);
      focusedEditing = null;
      renderAgentDetail();
    });
    const save = h("button", { class: "btn btn-tool primary", type: "button", title: "把草稿写入该 Agent 的配置(仅模型条目)" }, [focusedSaving ? "保存中…" : "保存"]);
    save.disabled = !dirty || focusedSaving;
    save.addEventListener("click", () => void saveFocusedModels());
    head.append(h("div", { class: "agent-models-tools" }, [input, add, reset, save]));
  } else {
    head.append(h("div", { class: "agent-locked-note" }, [focusedReason || "该 Agent 的模型不支持在此编辑"]));
  }
  panel.append(head);
  return panel;
}

/** 配置详情弹窗正文:状态区 + 已配置模型列表。 */
function agentDetailEl(focused: FocusedAgent): El {
  const wrap = h("div", { class: "agent-detail" }, []);
  wrap.append(agentPanelEl(focused));
  const list = h("div", { class: "models-list agent-detail-models", id: "agent-detail-models" }, []);
  renderDetailRows(list, focused);
  wrap.append(list);
  return wrap;
}

/** 详情弹窗里的模型行:草稿可编辑(本地),保存时才写盘。 */
function renderDetailRows(list: El, focused: FocusedAgent): void {
  if (focusedLoading) {
    list.append(h("div", { class: "log-empty" }, ["读取该 Agent 的模型配置…"]));
    return;
  }
  if (focusedDraft.length === 0) {
    list.append(
      h("div", { class: "log-empty" }, [
        focusedEditable ? "还没有写入模型:在上方输入 id 添加,然后点「保存」" : focusedReason || `${focused.name} 还没有写入模型(先点「配置」)`,
      ]),
    );
    return;
  }
  focusedDraft.forEach((id, index) => {
    if (focusedEditing?.index === index) {
      const input = h("input", { class: "input model-row-input", type: "text" });
      input.value = focusedEditing.value;
      input.setAttribute("aria-label", "编辑模型 id");
      input.addEventListener("input", () => {
        if (focusedEditing?.index === index) focusedEditing.value = input.value;
      });
      const ok = h("button", { class: "btn btn-tool", type: "button", title: "应用修改(仍在草稿中)" }, ["确定"]);
      const cancel = h("button", { class: "btn btn-tool", type: "button" }, ["取消"]);
      const commit = (): void => commitFocusedEdit(index, input.value);
      ok.addEventListener("click", commit);
      cancel.addEventListener("click", () => {
        focusedEditing = null;
        renderAgentDetail();
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          focusedEditing = null;
          renderAgentDetail();
        }
      });
      list.append(h("div", { class: "model-row model-row-editing" }, [input, ok, cancel]));
      input.focus();
      input.select();
      return;
    }
    const note = focusedModels.find((m) => m.id === id)?.note;
    const row = h("div", { class: "model-row" }, [
      h("span", { class: "model-row-id" }, [id]),
      ...(note ? [h("span", { class: "model-row-note" }, [note])] : []),
    ]);
    if (focusedEditable) {
      const edit = h("button", { class: "model-row-act", type: "button", title: "编辑模型 id" }, ["✎"]);
      const del = h("button", { class: "model-row-act model-row-del", type: "button", title: "从列表移除" }, ["×"]);
      edit.addEventListener("click", () => {
        focusedEditing = { index, value: id };
        renderAgentDetail();
      });
      del.addEventListener("click", () => void removeFocusedModel(index));
      row.append(edit, del);
    }
    list.append(row);
  });
}

/** 编辑模型 id(改的是草稿)。 */
function commitFocusedEdit(index: number, raw: string): void {
  const id = raw.trim();
  if (!id) {
    notify("模型 id 不能为空", "error");
    return;
  }
  if (focusedDraft.some((x, i) => i !== index && x === id)) {
    notify(`模型 ${id} 已在列表中`, "error");
    return;
  }
  focusedDraft = focusedDraft.map((x, i) => (i === index ? id : x));
  focusedEditing = null;
  renderAgentDetail();
}

/** 从草稿移除一个模型(先二次确认;仍不写盘)。 */
async function removeFocusedModel(index: number): Promise<void> {
  const id = focusedDraft[index];
  const f = focusedAgent;
  if (!id || !f) return;
  const ok = await confirmDialogAsync(
    `从 ${f.name} 的模型列表中移除「${id}」?\n这一步只改草稿,点「保存」并再次确认后才会写入配置。`,
    "移除",
    "取消",
    "btn-danger",
  );
  if (!ok) return;
  focusedDraft = focusedDraft.filter((_, i) => i !== index);
  focusedEditing = null;
  renderAgentDetail();
}

/** 保存草稿:先算变更,二次确认后只写模型条目。 */
async function saveFocusedModels(): Promise<void> {
  const f = focusedAgent;
  if (!f || focusedSaving) return;
  const ids = focusedDraft.map((x) => x.trim()).filter(Boolean);
  if (ids.length === 0) {
    notify("模型列表不能为空:至少保留一个模型", "error");
    return;
  }
  focusedSaving = true;
  renderAgentDetail();
  try {
    const p = await flows.planRefreshOne(f.tool, config, ids);
    if (p.skip || p.changes.length === 0) {
      notify(`${f.name}: ${p.skip ?? "模型列表没有变化"}`, "info");
      return;
    }
    const ok = await confirmDialogAsync(
      {
        title: `保存 ${f.name} 的模型列表（${ids.length} 个）？`,
        bullets: ["只更新模型条目，不改 base_url / 密钥 / 默认模型", "文件被外部改动过时自动备份（.bak-*）"],
        note: p.changes.join("\n"),
      },
      "保存",
      "取消",
    );
    if (!ok) return;
    const applied = await flows.applyRefreshPlans([p]);
    log(applied);
    notify(`已保存 ${f.name} 的模型列表（${ids.length} 个）`, "info");
    void detectAgentConfigOne(f.tool);
    focusedSaving = false;
    await loadAgentDetail(f);
    return;
  } catch (e) {
    notify(`保存失败: ${e}`, "error");
  } finally {
    focusedSaving = false;
    renderAgentDetail();
  }
}

/** 紧凑 token 数:1,000,000 → 1M;131072(128×1024) → 128K;384000 → 384K(十进制整千)。 */
function fmtTokensCompact(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1000) {
    const k = n / 1024;
    // 二进制口径的常见窗口(16K/32K/64K/128K/256K/512K → 2 的幂):131072 显示 128K 而不是 131K
    if (Number.isInteger(k) && (k & (k - 1)) === 0) return `${k}K`;
    return `${Math.round(n / 1000)}K`;
  }
  return String(n);
}

/** 单价紧凑显示:去掉多余的 0(1.74 → 1.74, 0.145 → 0.145)。 */
function fmtPrice(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(+n.toFixed(n < 0.01 ? 4 : 3));
}

/** 模型行的「⋯」悬浮详情:完整规格(上下文 / 输出 / 单价 / 缓存 / 能力)。 */
function modelInfoTip(r: ModelRow, m: ResolvedModel): El {
  const kv = (k: string, v: string): El =>
    h("div", { class: "tip-row" }, [h("span", { class: "tip-key tip-key-wide" }, [k]), h("span", {}, [v])]);
  const c = m.cost;
  const rows: El[] = [kv("模型 id", r.id)];
  if (m.name && m.name !== r.id) rows.push(kv("名称", m.name));
  if (r.ownedBy) rows.push(kv("供应商", r.ownedBy));
  rows.push(kv("上下文", `${m.contextWindow.toLocaleString("en-US")} tokens`));
  rows.push(kv("最大输出", `${m.maxTokens.toLocaleString("en-US")} tokens`));
  const pp = portalPricing?.[r.id];
  if (pp) rows.push(kv("门户价", `输入 ¥${fmtPrice(pp.input)} / 输出 ¥${fmtPrice(pp.output)}(每 1M tokens)`));
  if (c.input > 0 || c.output > 0) rows.push(kv(pp ? "官网价" : "单价", `输入 $${fmtPrice(c.input)} / 输出 $${fmtPrice(c.output)}(每 1M tokens)`));
  if (c.cacheRead > 0 || c.cacheWrite > 0) rows.push(kv("缓存单价", `读 $${fmtPrice(c.cacheRead)} / 写 $${fmtPrice(c.cacheWrite)}`));
  rows.push(kv("能力", `${m.reasoning ? "支持推理" : "非推理"} · 输入 ${m.input.join(" + ")}`));
  if (!isKnownModel(r.id)) rows.push(h("div", { class: "tip-note" }, ["未命中模型元数据表,以上规格按 id 推断"]));
  return h("div", { class: "tip-sections" }, [h("div", { class: "tip-sec" }, rows)]);
}

/** 一行放不下时按「供应商 → 单价 → 上下文元数据」顺序自动折叠(模型 id 永远完整展示);
    仍放不下再把状态徽标(new / 无思考)收起。 */
function collapseModelRowMeta(): void {
  const list = document.getElementById("models-list");
  if (!list) return;
  const hideOrder = [".model-row-owner", ".mrow-price", ".mrow-ctx"];
  for (const row of list.querySelectorAll<HTMLElement>(".model-pick-row")) {
    const groups = [...row.querySelectorAll<HTMLElement>(".mrow-g")];
    for (const g of groups) g.style.display = "";
    if (row.scrollWidth <= row.clientWidth) continue;
    for (const sel of hideOrder) {
      const g = row.querySelector<HTMLElement>(sel);
      if (!g) continue;
      g.style.display = "none";
      if (row.scrollWidth <= row.clientWidth) break;
    }
    if (row.scrollWidth > row.clientWidth) {
      row.querySelectorAll<HTMLElement>(".model-row-new, .model-row-warn").forEach((b) => (b.style.display = "none"));
    }
  }
}

/** 勾选状态变化后的界面同步(不改 DOM 结构,避免重建列表丢滚动位置)。 */
function syncModelSelectionUi(): void {
  const total = modelRows.length;
  const sel = readModelIds().length;
  const info = document.getElementById("model-selected-info");
  if (info) info.textContent = total > 0 ? `已选 ${sel} / ${total}` : "";
  const allBtn = document.getElementById("btn-models-all") as HTMLButtonElement | null;
  const noneBtn = document.getElementById("btn-models-none") as HTMLButtonElement | null;
  if (allBtn) allBtn.disabled = total === 0 || sel === total;
  if (noneBtn) noneBtn.disabled = sel === 0;
  document.querySelectorAll<HTMLElement>("#models-list .model-pick-row").forEach((row) => {
    const on = isModelSelected(row.dataset.modelId ?? "");
    row.classList.toggle("is-unchecked", !on);
    const box = row.querySelector<HTMLInputElement>(".model-row-check");
    if (box && box.checked !== on) box.checked = on;
  });
}

let modelsPersistTimer = 0;
/** 勾选/宽度这类高频 UI 偏好:防抖落盘,不打断操作。 */
function schedulePersistConfig(): void {
  window.clearTimeout(modelsPersistTimer);
  modelsPersistTimer = window.setTimeout(() => void persistConfig().catch(() => {}), 200);
}

/** 写入选中的模型:顶层 + 当前 profile 副本立即同步(防抖落盘前 applyProfile 也不会回退)。 */
function setSelectedModels(next: string[] | undefined): void {
  config.selectedModels = next;
  const p = config.profiles.find((x) => x.id === config.activeProfileId);
  if (p) p.selectedModels = next ? [...next] : undefined;
}

/** 勾选/取消勾选一个模型(不重建列表)。 */
function setModelSelected(id: string, on: boolean): void {
  const next = new Set(readModelIds());
  if (on) next.add(id);
  else next.delete(id);
  setSelectedModels(modelRows.filter((r) => next.has(r.id)).map((r) => r.id));
  syncModelSelectionUi();
  schedulePersistConfig();
}

/** 全选 / 全不选。 */
function selectAllModels(on: boolean): void {
  setSelectedModels(on ? modelRows.map((r) => r.id) : []);
  syncModelSelectionUi();
  schedulePersistConfig();
}

/** 单行:勾选框 + 模型 id(永不截断) + 徽标 + 元数据列(上下文/输出 | 单价 | 供应商,定宽对齐) + 「⋯」详情。 */
function modelRowEl(r: ModelRow): El {
  const meta = resolveModelMeta(r.id);
  const checked = isModelSelected(r.id);
  const box = h("input", { type: "checkbox", class: "model-row-check", "aria-label": `勾选 ${r.id}` }) as HTMLInputElement;
  box.checked = checked;
  box.addEventListener("change", () => setModelSelected(r.id, box.checked));

  // 三列定宽(对齐成表格列):上下文/输出 | 单价 | 供应商;缺值用「—」占位保持列对齐
  const c = meta.cost;
  const hasCost = c.input > 0 || c.output > 0;
  const pp = portalPricing?.[r.id];
  const ctxText = `${fmtTokensCompact(meta.contextWindow)}/${fmtTokensCompact(meta.maxTokens)}`;
  // 价格优先用门户(公司计费口径,¥),没有则退回 canonical 官方参考价($)
  const priceText = pp
    ? `¥${fmtPrice(pp.input)}/¥${fmtPrice(pp.output)}`
    : hasCost
      ? `$${fmtPrice(c.input)}/$${fmtPrice(c.output)}`
      : "—";
  const priceTitle = pp
    ? `门户价 输入 ¥${fmtPrice(pp.input)} / 输出 ¥${fmtPrice(pp.output)}(每 1M tokens)`
    : hasCost
      ? `官方参考价 输入 $${fmtPrice(c.input)} / 输出 $${fmtPrice(c.output)}(每 1M tokens)`
      : "无单价元数据";
  const groups: El[] = [
    h("span", { class: "mrow-g mrow-ctx", title: `上下文 ${meta.contextWindow.toLocaleString("en-US")} / 最大输出 ${meta.maxTokens.toLocaleString("en-US")} tokens` }, [ctxText]),
    h("span", { class: `mrow-g mrow-price${pp ? " mrow-portal" : hasCost ? "" : " mrow-empty"}`, title: priceTitle }, [priceText]),
    h("span", { class: `mrow-g mrow-owner model-row-owner${r.ownedBy ? "" : " mrow-empty"}`, title: r.ownedBy ? `供应商 ${r.ownedBy}` : "未知供应商" }, [r.ownedBy ?? "—"]),
  ];

  const more = h("button", { class: "model-row-more", type: "button", "aria-label": `${r.id} 的模型详情` }, ["⋯"]);
  const tip = (): El => modelInfoTip(r, meta);
  more.addEventListener("mouseenter", () => showTip(more, tip()));
  more.addEventListener("mouseleave", hideTip);
  more.addEventListener("focus", () => showTip(more, tip()));
  more.addEventListener("blur", hideTip);

  const row = h("div", { class: `model-row model-pick-row${checked ? "" : " is-unchecked"}`, "data-model-id": r.id }, [
    box,
    h("span", { class: "model-row-id" }, [r.id]),
    // 未命中元数据表(规格为推断值)的模型标 "new"
    ...(!isKnownModel(r.id) ? [h("span", { class: "model-row-new", title: "未命中模型元数据表,规格按 id 推断" }, ["new"])] : []),
    // 网关兼容层强制关思考的模型:显式标注,避免用户以为它是常规推理模型
    ...(gatewayThinkingDisabled(r.id)
      ? [h("span", { class: "model-row-warn", title: "该模型在本网关上带工具时思考被强制关闭(上游限制:function tools 与 reasoning_effort 互斥)。需要思考+工具请换模型;自动挑选默认模型时会跳过它" }, ["无思考"])]
      : []),
    h("span", { class: "model-row-meta" }, groups),
    more,
  ]);
  // 点整行切换勾选(点「⋯」/ 勾选框自身除外)
  row.addEventListener("click", (ev) => {
    const t = ev.target as Element;
    if (t === box || t.closest(".model-row-more")) return;
    box.checked = !box.checked;
    box.dispatchEvent(new Event("change", { bubbles: true }));
  });
  return row;
}

/** 渲染左侧模型列表:始终是网关全量模型(勾选=要写入各 Agent 的模型;删除不再改列表)。 */
function renderModelsList(): void {
  const list = document.getElementById("models-list");
  if (!list) return;
  const q = modelSearchQuery;
  const match = (id: string, owner?: string): boolean =>
    !q || id.toLowerCase().includes(q) || (owner ?? "").toLowerCase().includes(q);
  list.replaceChildren();
  const rows = q ? modelRows.filter((m) => match(m.id, m.ownedBy)) : modelRows;
  if (modelRows.length === 0) list.append(h("div", { class: "log-empty" }, ["填写网关后点「重新拉取」获取模型列表"]));
  else if (rows.length === 0) list.append(h("div", { class: "log-empty" }, [`没有匹配「${q}」的模型`]));
  // 供应商列始终保留(像表格一样跨行对齐)
  for (const r of rows) list.append(modelRowEl(r));
  const c = document.getElementById("model-count");
  if (c) c.textContent = q ? `${rows.length} / ${modelRows.length} 个模型` : `${modelRows.length} 个模型`;
  const title = document.getElementById("models-title-text");
  if (title) {
    title.textContent = "模型列表";
    title.title = "";
  }
  const doubao = document.getElementById("doubao-filter-row");
  if (doubao) doubao.hidden = false;
  syncModelSelectionUi();
  requestAnimationFrame(collapseModelRowMeta);
}

/** 设置模型列表(替换式),并维护勾选状态:
    清理已不存在的模型;selectNew=true(重新拉取)时新出现的模型默认勾选。 */
function setModelRows(rows: ModelRow[], opts?: { selectNew?: boolean }): void {
  const prev = new Set(modelRows.map((r) => r.id));
  modelRows = rows;
  if (config.selectedModels) {
    const ids = new Set(rows.map((r) => r.id));
    const kept = config.selectedModels.filter((id) => ids.has(id));
    const fresh = opts?.selectNew
      ? rows.filter((r) => !prev.has(r.id) && !kept.includes(r.id)).map((r) => r.id)
      : [];
    setSelectedModels([...kept, ...fresh]);
  }
  renderModelsList();
}

// ---------------------------------------------------------------------------
// 模型列表侧边栏:宽度可拖动 + 记忆(限最小/最大宽度)
// ---------------------------------------------------------------------------

const MODELS_PANE_DEFAULT = 540;
/** 最小宽度 = 默认宽度:保证三列元数据(上下文/单价/供应商)整列可见,不能再压窄。 */
const MODELS_PANE_MIN = 540;
const MODELS_PANE_MAX = 680;
let modelsPaneWidth = MODELS_PANE_DEFAULT;

function clampModelsPaneWidth(w: number): number {
  return Math.max(MODELS_PANE_MIN, Math.min(MODELS_PANE_MAX, Math.round(w)));
}

/** 应用模型列表侧边栏宽度(并触发元数据折叠重算)。 */
function applyModelsPaneWidth(w: number): void {
  modelsPaneWidth = clampModelsPaneWidth(w);
  const col = document.getElementById("col-models");
  if (col) {
    col.style.flex = `0 0 ${modelsPaneWidth}px`;
    col.style.width = `${modelsPaneWidth}px`;
  }
  document.getElementById("col-resizer")?.setAttribute("aria-valuenow", String(modelsPaneWidth));
  document.getElementById("col-resizer")?.setAttribute("aria-valuemin", String(MODELS_PANE_MIN));
  document.getElementById("col-resizer")?.setAttribute("aria-valuemax", String(MODELS_PANE_MAX));
  requestAnimationFrame(collapseModelRowMeta);
}

/** 绑定列边界拖动:拖动实时改宽度,松手落盘(modelsPaneWidth);方向键 ±16px。 */
function initModelsPaneResize(): void {
  const resizer = document.getElementById("col-resizer");
  const col = document.getElementById("col-models");
  if (!resizer || !col) return;
  const persistWidth = (): void => {
    config.modelsPaneWidth = modelsPaneWidth;
    schedulePersistConfig();
  };
  resizer.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    const pe = ev as PointerEvent;
    resizer.classList.add("dragging");
    document.body.classList.add("col-resizing");
    const left = col.getBoundingClientRect().left;
    const move = (e: PointerEvent): void => applyModelsPaneWidth(e.clientX - left);
    const up = (e: PointerEvent): void => {
      resizer.classList.remove("dragging");
      document.body.classList.remove("col-resizing");
      resizer.removeEventListener("pointermove", move);
      resizer.removeEventListener("pointerup", up);
      resizer.removeEventListener("pointercancel", up);
      try {
        resizer.releasePointerCapture(e.pointerId);
      } catch {
        /* 忽略:部分合成事件没有真实指针 */
      }
      persistWidth();
    };
    try {
      resizer.setPointerCapture(pe.pointerId);
    } catch {
      /* 忽略 */
    }
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", up);
    resizer.addEventListener("pointercancel", up);
    move(pe);
  });
  resizer.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    applyModelsPaneWidth(modelsPaneWidth + (ev.key === "ArrowRight" ? 16 : -16));
    persistWidth();
  });
  applyModelsPaneWidth(config.modelsPaneWidth ?? MODELS_PANE_DEFAULT);
  void refreshPortalPricing();
}

/** 连接状态点(标题行右侧):灰=未测试,蓝脉冲=连接中,绿=成功,红=失败。 */
function setConnStatus(state: "idle" | "checking" | "ok" | "error", tip?: string): void {
  const dot = $("conn-status");
  dot.classList.remove("status-idle", "status-checking", "status-ok", "status-error");
  dot.classList.add(`status-${state}`);
  dot.title = tip ?? { idle: "未测试连接", checking: "连接中…", ok: "连接成功", error: "连接失败" }[state];
}

/** 拉取模型并渲染到侧栏;失败时置红并抛出,由调用方 run() 统一报错。 */
async function fetchAndRenderModels(): Promise<void> {
  setConnStatus("checking");
  try {
    const info = await flows.testConnection(config.baseUrl, config.apiKey);
    let shown = info;
    if (config.excludeDoubao) {
      shown = info.filter((m) => !flows.isDoubaoModel(m.id));
    }
    setModelRows(shown, { selectNew: true });
    void refreshPortalPricing();
    config.models = shown.map((m) => ({ id: m.id, ownedBy: m.ownedBy })); // 持久化,避免刷新/升级后模型项丢失
    setConnStatus("ok", `连接成功,拉取到 ${info.length} 个模型(展示 ${shown.length})`);
    notify(`连接成功,拉取到 ${info.length} 个模型(展示 ${shown.length})`, "info");
    gatewayConnected = true;
    syncCardLock(); // 连接成功:解锁模型列表/工具接入卡片
  } catch (e) {
    setConnStatus("error", `连接失败: ${e}`);
    gatewayConnected = false;
    syncCardLock(); // 连接失败:重新锁定
    // 鉴权失败是最常见的「配置失效」:直接把连接管理弹出来,而不是只留一行红字
    if (/\b(401|403)\b|unauthorized|invalid api key/i.test(String(e)) && !profileOverlay) openProfileModal();
    throw e;
  }
}

function validateProvider(): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(config.provider)) {
    notify("Provider 名只能包含 A-Za-z0-9 . _ -,且不能以符号开头", "error");
    return false;
  }
  if (!config.baseUrl) {
    notify("请先填写 Base URL", "error");
    return false;
  }
  if (!config.apiKey) {
    notify("请先填写 API Key", "error");
    return false;
  }
  return true;
}

async function ensureModels(): Promise<string[] | null> {
  if (modelRows.length === 0) {
    // 未拉取模型时自动拉取,再开始配置
    if (!config.baseUrl) {
      notify("请先填写 Base URL", "error");
      return null;
    }
    try {
      const info = await flows.testConnection(config.baseUrl, config.apiKey);
      setModelRows(info, { selectNew: true });
    } catch (e) {
      notify(`自动拉取模型失败: ${e}`, "error");
      return null;
    }
  }
  let ids = readModelIds();
  if (ids.length === 0) {
    notify("尚未勾选任何模型,请先在左侧模型列表勾选至少一个模型", "error");
    return null;
  }
  if (config.excludeDoubao) {
    ids = flows.filterDoubao(ids, true);
  }
  if (ids.length === 0) {
    notify("勾选的模型被「过滤 Doubao」全部过滤,请取消过滤或勾选其它模型", "error");
    return null;
  }
  return ids;
}

let tipEl: El | null = null;

/** JS tooltip:fixed 定位逃逸弹窗 overflow:hidden,自动贴边不截断。内容支持文本或 DOM 节点。
 *  wide=true 时定宽换行(长说明用;默认按内容定宽不折行)。 */
function showTip(target: El, text: string | El, opts?: { wide?: boolean }): void {
  hideTip();
  const el = h("div", { class: `tip-popup${opts?.wide ? " tip-wide" : ""}` }, [text instanceof Node ? text : document.createTextNode(text)]);
  document.body.append(el);
  const r = target.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  // 垂直:默认显示在目标上方;顶部放不下时放下方;仍放不下时贴底
  let top = r.top - er.height - 6;
  if (top < 8) top = r.bottom + 6;
  if (top + er.height > window.innerHeight - 8) top = window.innerHeight - er.height - 8;
  el.style.top = `${Math.max(8, top)}px`;
  // 水平:居中于目标,整体钳制在视口内(不超出/截断);不用 transform,避免钳制后偏移
  const wantLeft = r.left + r.width / 2 - er.width / 2;
  const left = Math.min(Math.max(8, wantLeft), window.innerWidth - er.width - 8);
  el.style.left = `${Math.max(8, left)}px`;
  el.style.transform = "none";
  tipEl = el;
}

function hideTip(): void {
  tipEl?.remove();
  tipEl = null;
}

/** Promise 弹窗(确认/选择)的关闭回调:ESC/批量清理时走各自回调结算,避免 await 永久挂起。 */
const overlayDismissers = new WeakMap<Element, () => void>();

/** 清理所有残留弹窗(自愈:避免旧 overlay 堆积导致假卡死)。 *//** 清理所有残留弹窗(自愈:避免旧 overlay 堆积导致假卡死)。 */
function clearOverlays(): void {
  document.querySelectorAll(".modal-overlay").forEach((el) => {
    const dismiss = overlayDismissers.get(el);
    if (dismiss) dismiss(); // Promise 弹窗按「取消」结算,否则其 await 永不返回
    else el.remove();
  });
}

/** 确认弹窗正文:简单一句话用字符串;要列要点的写成 { title, bullets, note }。 */
type ConfirmBody = string | { title: string; bullets?: string[]; note?: string };

function confirmBodyNodes(body: ConfirmBody): El[] {
  if (typeof body === "string") return [h("p", { class: "confirm-text" }, [body])];
  const nodes: El[] = [h("p", { class: "confirm-title" }, [body.title])];
  if (body.bullets && body.bullets.length > 0) {
    nodes.push(h("ul", { class: "confirm-list" }, body.bullets.map((b) => h("li", {}, [b]))));
  }
  if (body.note) nodes.push(h("p", { class: "confirm-note" }, [body.note]));
  return nodes;
}

/** 自定义确认弹窗(window.confirm 在 Tauri WebView 下不可用,故自实现)。
 * 不清除已有弹窗:允许叠加在还原弹窗等上层做二次确认(ESC 只关最上层)。
 * okClass 用于危险操作的红色确认按钮(如 btn-danger-solid)。 */
function confirmDialog(message: ConfirmBody, onOk: () => void, okLabel = "确认", cancelLabel = "取消", okClass = ""): void {
  void confirmDialogAsync(message, okLabel, cancelLabel, okClass).then((ok) => {
    if (ok) onOk();
  });
}

/** confirmDialog 的 Promise 版(刷新模型流程:先算变更、确认后才写入)。 */
function confirmDialogAsync(message: ConfirmBody, okLabel = "确认", cancelLabel = "取消", okClass = ""): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = h("div", { class: "modal-overlay" }, []);
    const modal = h("div", { class: "modal modal-sm" }, [
      ...confirmBodyNodes(message),
      h("div", { class: "modal-footer" }, [
        h("button", { class: "btn btn-ghost" }, [cancelLabel]),
        h("button", { class: `btn ${okClass}`.trim() }, [okLabel]),
      ]),
    ]);
    const [cancel, ok] = modal.querySelectorAll("button");
    const close = (result: boolean): void => {
      overlay.remove();
      resolve(result);
    };
    cancel.addEventListener("click", () => close(false));
    ok.addEventListener("click", () => close(true));
    overlayDismissers.set(overlay, () => close(false));
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(false);
    });
    overlay.append(modal);
    document.body.append(overlay);
  });
}

function openCodexModelPicker(ids: string[], preselect: string[], cap: number, defaultModel: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    const selected = new Set(preselect);
    // 展示顺序与 models.json 的写入顺序一致(按 id 排序)
    const sortedIds = [...ids].sort((a, b) => a.localeCompare(b));
    const overlay = h("div", { class: "modal-overlay" }, []);
    const counter = h("span", { class: "picker-counter" }, []);
    const filter = h("input", { class: "input picker-filter", type: "text", placeholder: "搜索模型…" }, []);
    const list = h("div", { class: "modal-list picker-list" }, []);
    const ok = h("button", { class: "btn" }, []);
    const cancel = h("button", { class: "btn btn-ghost" }, ["取消"]);
    const modal = h("div", { class: "modal" }, [
      h("h3", {}, [`Codex 可见模型(最多 ${cap} 个)`]),
      h("div", { class: "modal-sub" }, [
        `Codex 客户端的模型列表超过 ${cap} 个会渲染错乱,请选择要在选择器里显示的模型;` +
          `未选中的以 visibility="hide" 写入(不出现在选择器,但仍保留在目录里,可作默认模型 / codex -m <id> 指定)。`,
      ]),
      h("div", { class: "picker-toolbar" }, [filter, counter]),
      list,
    ]);

    const sync = (): void => {
      counter.textContent = `已选 ${selected.size}/${cap}`;
      ok.textContent = `确认(${selected.size}/${cap})`;
      if (selected.size === 0) ok.setAttribute("disabled", "disabled");
      else ok.removeAttribute("disabled");
    };
    const render = (): void => {
      const q = filter.value.trim().toLowerCase();
      list.replaceChildren();
      for (const id of sortedIds) {
        if (q && !id.toLowerCase().includes(q)) continue;
        const on = selected.has(id);
        const box = h("input", { type: "checkbox" }, []) as HTMLInputElement;
        box.checked = on;
        box.disabled = !on && selected.size >= cap; // 到达上限后其余条目不可勾选
        const row = h("label", { class: `picker-row${on ? " on" : ""}` }, [
          box,
          h("span", { class: "picker-id" }, [id]),
          ...(id === defaultModel ? [h("span", { class: "model-row-owner", title: "config.toml 里的默认模型" }, ["默认"])] : []),
        ]);
        box.addEventListener("change", () => {
          if (box.checked) selected.add(id);
          else selected.delete(id);
          render(); // 重渲染以同步计数、行态与「已达上限」的可勾选性
        });
        list.append(row);
      }
      sync();
    };
    const close = (result: string[] | null): void => {
      overlay.remove();
      resolve(result);
    };
    filter.addEventListener("input", render);
    filter.addEventListener("click", (e) => e.stopPropagation());
    cancel.addEventListener("click", () => close(null));
    ok.addEventListener("click", () => close([...selected]));
    overlayDismissers.set(overlay, () => close(null));
    modal.append(h("div", { class: "modal-footer" }, [cancel, ok]));
    overlay.append(modal);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(null);
    });
    document.body.append(overlay);
    render();
    filter.focus();
  });
}

/** Codex 端点选择弹窗:ChatGPT 兼容端点有值时默认选中;留空时自动使用 Base URL。 */
function openCodexEndpointModal(cfg: bridge.AppConfig): Promise<appcfg.CodexBaseUrlSource | null> {
  return new Promise((resolve) => {
    const chatgptUrl = cfg.chatgptBaseUrl.trim();
    const baseUrl = cfg.baseUrl.trim();
    const defaultChoice = appcfg.resolvedCodexBaseUrlSource(cfg);
    const proxyOn = cfg.codexProxy?.enabled ?? true;
    const proxyPort = cfg.codexProxy?.port ?? CODX_PROXY_DEFAULT_PORT;

    const overlay = h("div", { class: "modal-overlay" }, []);
    const chatgptRadio = h("input", { type: "radio", name: "codex-base-source", value: "chatgpt" }) as HTMLInputElement;
    chatgptRadio.checked = defaultChoice === "chatgpt";
    chatgptRadio.disabled = !chatgptUrl;
    const baseRadio = h("input", { type: "radio", name: "codex-base-source", value: "base" }) as HTMLInputElement;
    baseRadio.checked = defaultChoice === "base";

    let syncOptionStyles: () => void = () => {};
    const makeOption = (
      value: appcfg.CodexBaseUrlSource,
      title: string,
      url: string,
      desc: string,
      radio: HTMLInputElement,
    ): El => {
      const label = h("label", { class: "codex-endpoint-option" }, [
        radio,
        h("div", { class: "codex-endpoint-content" }, [
          h("div", { class: "codex-endpoint-title" }, [title]),
          h("div", { class: "codex-endpoint-url" }, [url]),
          h("div", { class: "codex-endpoint-desc" }, [desc]),
        ]),
      ]);
      if (radio.checked) label.classList.add("selected");
      if (radio.disabled) label.classList.add("disabled");
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        chatgptRadio.checked = value === "chatgpt";
        baseRadio.checked = value === "base";
        syncOptionStyles();
      });
      return label;
    };
    const options = [
      makeOption(
        "chatgpt",
        "ChatGPT 兼容端点",
        chatgptUrl || "未配置（自动使用 Base URL）",
        chatgptUrl ? "直连该端点，不经过本机转换代理" : "兼容端点留空时自动使用 Base URL",
        chatgptRadio,
      ),
      makeOption(
        "base",
        "Base URL",
        baseUrl || "(未填写)",
        proxyOn ? `经本机转换代理 localhost:${proxyPort}（Responses → Chat）` : "直连网关（转换代理已关闭）",
        baseRadio,
      ),
    ];
    syncOptionStyles = () => {
      chatgptRadio.closest(".codex-endpoint-option")?.classList.toggle("selected", chatgptRadio.checked);
      baseRadio.closest(".codex-endpoint-option")?.classList.toggle("selected", baseRadio.checked);
    };

    const cancel = h("button", { class: "btn btn-ghost", type: "button" }, ["取消"]);
    const ok = h("button", { class: "btn", type: "button", id: "btn-codex-endpoint-ok", "data-autofocus": "" }, ["确认"]);
    const modal = h("div", { class: "modal codex-config-modal" }, [
      h("h3", {}, ["配置 Codex"]),
      h("div", { class: "modal-sub" }, ["选择 Codex 使用的 base_url；其它配置保留，文件被外部改动过时自动备份。"]),
      h("div", { class: "codex-endpoint-options", role: "radiogroup", "aria-label": "Codex 端点" }, options),
      h("div", { class: "modal-footer" }, [cancel, ok]),
    ]);
    const close = (result: appcfg.CodexBaseUrlSource | null): void => {
      overlay.remove();
      resolve(result);
    };
    cancel.addEventListener("click", () => close(null));
    ok.addEventListener("click", () => close(chatgptRadio.checked ? "chatgpt" : "base"));
    overlayDismissers.set(overlay, () => close(null));
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(null);
    });
    overlay.append(modal);
    document.body.append(overlay);
  });
}

/** Codex 可见集合记忆(上次的选择 + 当时的模型列表)。 */
function codexMemory(): { listed?: string[]; known?: string[] } {
  return { listed: config.codexListed, known: config.codexKnown };
}

/** 计算 Codex 可见集合:沿用上次的选择(网关后续新增的模型仍会触发超上限弹框);
 *  超上限时弹选择框;返回最终集合(用户取消返回 null)。 */
async function resolveCodexListed(ids: string[]): Promise<string[] | null> {
  const p = await flows.codexListedPlan(config, ids, codexMemory());
  if (!p.needsChoice) return p.listed;
  return await openCodexModelPicker(ids, p.listed, CODX_MAX_LISTED_MODELS, p.defaultModel);
}

/** 记住 Codex 可见选择与当时的模型列表。 */
function rememberCodexChoice(listed: string[], known: string[]): void {
  config.codexListed = [...listed];
  config.codexKnown = [...known];
}

/** Claude 模型映射弹窗:为每个角色选模型,按上下文映射表自动加 [1m]/[200k] 后缀。 */
function openClaudeConfigModal(): void {
  clearOverlays();
  void run("Claude 模型选择", async () => {
    readFields();
    if (!validateProvider()) return;
    if (modelRows.length === 0) {
      if (!config.baseUrl) {
        notify("请先填写 Base URL", "error");
        return;
      }
      try {
        const info = await flows.testConnection(config.baseUrl, config.apiKey);
        setModelRows(info, { selectNew: true });
      } catch (e) {
        notify(`自动拉取模型失败: ${e}`, "error");
        return;
      }
    }
    let ids = readModelIds();
    if (ids.length === 0) {
      notify("尚未勾选任何模型,请先在左侧模型列表勾选至少一个模型", "error");
      return;
    }
    if (config.excludeDoubao) ids = flows.filterDoubao(ids, true);
    if (ids.length === 0) {
      notify("勾选的模型被「过滤 Doubao」全部过滤,无法配置 Claude", "error");
      return;
    }
    ids.sort((a, b) => a.localeCompare(b));

    // 默认值:优先取当前 ~/.claude/settings.json 的配置(去掉 [1m]/[200k] 后缀),
    // 不在模型列表内或未配置时退回常用默认
    const def = config.defaultModel && ids.includes(config.defaultModel)
      ? config.defaultModel
      : ids.includes("deepseek-v4-flash")
        ? "deepseek-v4-flash"
        : ids[0];
    const current = await flows.getClaudeCurrentRoles();
    const pickDefault = (key: "main" | "haiku" | "sonnet" | "opus" | "fable" | "subagent"): string => {
      const cur = current?.[key] ?? "";
      return cur && ids.includes(cur) ? cur : def;
    };

    const roleDefs: { key: "main" | "haiku" | "sonnet" | "opus" | "fable" | "subagent"; env: string; desc: string }[] = [
      { key: "main", env: "ANTHROPIC_MODEL", desc: "主模型:默认会话使用的模型" },
      { key: "haiku", env: "ANTHROPIC_DEFAULT_HAIKU_MODEL", desc: "Haiku 快速模型:后台任务 / 轻量调用" },
      { key: "sonnet", env: "ANTHROPIC_DEFAULT_SONNET_MODEL", desc: "Sonnet 模型:日常任务" },
      { key: "opus", env: "ANTHROPIC_DEFAULT_OPUS_MODEL", desc: "Opus 模型:复杂任务" },
      { key: "fable", env: "ANTHROPIC_DEFAULT_FABLE_MODEL", desc: "Fable 模型" },
      { key: "subagent", env: "CLAUDE_CODE_SUBAGENT_MODEL", desc: "子代理使用的模型" },
    ];
    const selects: Record<string, { value: () => string }> = {};

    const overlay = h("div", { class: "modal-overlay" }, []);
    const modal = h("div", { class: "modal" }, [
      h("h3", {}, ["Claude 模型映射"]),
      h("div", { class: "modal-sub" }, ["为每个角色选择模型;按上下文映射表自动加 [1m]/[200k] 后缀"]),
    ]);
    const list = h("div", { class: "modal-list" }, []);
    for (const r of roleDefs) {
      const preview = h("span", { class: "claude-preview" }, []);
      const updatePreview = (v: string): void => {
        const cw = buildResolvedModels([v])[0]?.contextWindow ?? 0;
        const suffix = claudeModelSuffix(cw);
        preview.textContent = suffix ? `[${suffix}]` : "";
      };
      const sel = customSelect(ids, pickDefault(r.key), updatePreview);
      selects[r.key] = sel;
      updatePreview(sel.value());
      const tip = h("button", { class: "claude-tip", type: "button", "aria-label": r.desc, title: r.desc }, ["?"]);
      tip.addEventListener("mouseenter", () => showTip(tip, r.desc));
      tip.addEventListener("mouseleave", hideTip);
      tip.addEventListener("focus", () => showTip(tip, r.desc));
      tip.addEventListener("blur", hideTip);
      list.append(h("div", { class: "claude-role-row" }, [
        h("span", { class: "claude-role-label" }, [r.env, tip]),
        sel.el,
        preview,
      ]));
    }
    modal.append(list);
    const ok = h("button", { class: "btn" }, ["生成配置"]);
    const cancel = h("button", { class: "btn btn-ghost" }, ["取消"]);
    cancel.addEventListener("click", () => overlay.remove());
    ok.addEventListener("click", () => {
      overlay.remove();
      void run("Claude 配置", async () => {
        const r = await flows.configureClaude(config, {
          main: selects.main.value(),
          haiku: selects.haiku.value(),
          sonnet: selects.sonnet.value(),
          opus: selects.opus.value(),
          fable: selects.fable.value(),
          subagent: selects.subagent.value(),
        });
        log(r.lines);
        notifyApplied("Claude Code", r);
        void detectAgentConfigOne("claude");
      });
    });
    modal.append(h("div", { class: "modal-footer" }, [cancel, ok]));
    overlay.append(modal);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
    document.body.append(overlay);
  });
}

/** 还原弹窗:列出所选工具的全部备份,支持应用/改名/删除/查看编辑。 */
function openRestoreModal(tool: string): void {
  clearOverlays();
  const toolName = tool === "pi" ? "Pi" : tool; // pi 显示名首字母大写
  void run(`还原(${toolName})`, async () => {
    const targets = await flows.getRestoreTargets(tool);
    const collect = async (): Promise<BackupRow[]> => {
      const out: BackupRow[] = [];
      for (const t of targets) {
        for (const b of await flows.listBackups(t.path)) {
          out.push({
            label: t.label,
            targetPath: t.path,
            base: bridge.basenamePath(t.path),
            name: b.name,
            path: b.path,
            time: new Date(b.mtimeMs).toLocaleString(),
            size: `${(b.size / 1024).toFixed(1)}KB`,
          });
        }
      }
      return out;
    };
    let rows = await collect();
    if (rows.length === 0) {
      notify(`${tool} 暂无备份(写入前检测到外部改动时会自动备份 .bak-*)`, "info");
      return;
    }

    const overlay = h("div", { class: "modal-overlay" }, []);
    const modal = h("div", { class: "modal restore-modal" }, [
      h("h3", {}, [`还原 - ${toolName}`]),
      h("div", { class: "modal-sub" }, [`共 ${rows.length} 个备份。点击条目查看/编辑配置;「应用」还原到当前配置、「改名」重命名、「删除」删除`]),
    ]);
    const list = h("div", { class: "modal-list" }, []);

    /** 应用备份后弹窗内联显示结果。 */
    const showResult = (label: string, backup?: string): void => {
      list.replaceChildren(
        h("div", { class: "modal-result" }, [
          `✓ 已还原「${label}」`,
          h("div", { class: "hint" }, [backup ? `当前文件已备份: ${bridge.basenamePath(backup)}` : ""]),
        ]),
      );
    };
    /** 播放按钮:二次确认后应用备份。 */
    const applyRow = (b: BackupRow): void => {
      confirmDialog(`将用备份「${b.name}」覆盖「${b.label}」?当前配置会先备份为 .bak-pre-restore-*,确认?`, () => {
        void run("还原", async () => {
          const r = await flows.restoreBackup(b.targetPath, b.path);
          showResult(b.label, r.backup);
          notify(`已还原 ${b.label}${r.backup ? `,当前文件已备份 ${bridge.basenamePath(r.backup)}` : ""}`, "info");
          if (tool === "pi") notify("还原后重启 Pi 生效", "info");
        });
      });
    };
    /** 重命名/删除/编辑保存后重新拉取列表,保证名称/大小/时间准确。 */
    const refresh = async (): Promise<void> => {
      rows = await collect();
      render();
    };
    const render = (): void => {
      list.replaceChildren();
      for (const b of rows) {
        const main = h("button", { class: "modal-row-main", type: "button" }, [
          h("span", { class: "modal-label" }, [b.label]),
          h("span", { class: "modal-name", title: b.name }, [b.name]),
          h("span", { class: "modal-meta" }, [`${b.time} · ${b.size}`]),
        ]);
        main.addEventListener("click", () => openBackupEditor(b, () => void refresh()));
        const play = h("button", { class: "backup-action-btn", type: "button", title: "应用此备份(还原到当前配置)" }, ["应用"]);
        play.addEventListener("click", () => applyRow(b));
        const rename = h("button", { class: "backup-action-btn", type: "button", title: "重命名备份" }, ["改名"]);
        rename.addEventListener("click", () => openRenameModal(b, () => void refresh()));
        const del = h("button", { class: "backup-action-btn danger", type: "button", title: "删除备份" }, ["删除"]);
        del.addEventListener("click", () =>
          confirmDialog(`确定删除备份「${b.name}」?删除后不可恢复。`, () => {
            void run("删除备份", async () => {
              await bridge.deleteFile(b.path);
              notify(`已删除 ${b.name}`, "info");
              await refresh();
            });
          }, "删除", "取消", "btn-danger-solid"),
        );
        list.append(h("div", { class: "modal-row" }, [main, h("div", { class: "backup-actions" }, [play, rename, del])]));
      }
    };
    render();
    modal.append(list);
    const close = h("button", { class: "btn btn-ghost", id: "modal-close" }, ["关闭"]);
    close.addEventListener("click", () => overlay.remove());
    // 清理自动备份:每个文件保留最近 N 个(手动重命名的备份不动),解决频繁写盘留下的堆积
    const cleanup = h("button", { class: "btn btn-ghost", type: "button", title: `每个文件保留最近 ${BACKUP_KEEP_AUTO} 个自动备份,删除更早的;手动重命名的备份不受影响` }, ["清理自动备份"]);
    cleanup.addEventListener("click", () =>
      void run("清理备份", async () => {
        const stale: BackupRow[] = [];
        for (const t of targets) {
          for (const b of await flows.planBackupCleanup(t.path)) {
            stale.push({ label: t.label, targetPath: t.path, base: bridge.basenamePath(t.path), name: b.name, path: b.path, time: "", size: "" });
          }
        }
        if (stale.length === 0) {
          notify(`没有需要清理的自动备份(每个文件保留最近 ${BACKUP_KEEP_AUTO} 个;手动重命名的备份不参与)`, "info");
          return;
        }
        const names = stale.slice(0, 5).map((s) => s.name).join("、");
        const ok = await confirmDialogAsync(
          {
            title: `删除 ${stale.length} 个自动备份？`,
            bullets: [`每个文件只保留最近 ${BACKUP_KEEP_AUTO} 个自动备份，手动重命名的不受影响`, "删除后不可恢复"],
            note: `${names}${stale.length > 5 ? " …" : ""}`,
          },
          "删除",
          "取消",
          "btn-danger-solid",
        );
        if (!ok) return;
        const n = await flows.deleteBackups(stale.map((s) => s.path));
        notify(`已清理 ${n} 个自动备份`, "info");
        await refresh();
      }),
    );
    modal.append(h("div", { class: "modal-footer" }, [cleanup, close]));
    overlay.append(modal);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
    document.body.append(overlay);
  });
}

type BackupRow = { label: string; targetPath: string; base: string; name: string; path: string; time: string; size: string };

/** 查看/编辑备份内容:保存(校验格式)写回备份文件,应用(校验格式)还原到当前配置。 */
function openBackupEditor(b: BackupRow, onDone: () => void): void {
  const overlay = h("div", { class: "modal-overlay" }, []);
  const ta = h("textarea", { class: "backup-editor", spellcheck: "false" }, []);
  const gutter = h("div", { class: "editor-gutter" }, []);
  // 行号侧栏:与 textarea 字体/行高/内边距一致,输入时重算行数,滚动时同步偏移
  const syncGutter = (): void => {
    const lines = ta.value.split("\n").length;
    let nums = "";
    for (let i = 1; i <= lines; i++) nums += `${i}\n`;
    gutter.textContent = nums;
    gutter.scrollTop = ta.scrollTop;
  };
  ta.addEventListener("input", syncGutter);
  ta.addEventListener("scroll", () => {
    gutter.scrollTop = ta.scrollTop;
  });
  const modal = h("div", { class: "modal" }, [
    h("h3", {}, [`查看/编辑 - ${b.name}`]),
    h("div", { class: "modal-sub" }, [`${b.label} · 保存写回备份文件,应用还原到当前配置(均校验格式)`]),
    h("div", { class: "editor-wrap" }, [gutter, ta]),
  ]);
  const cancel = h("button", { class: "btn btn-ghost" }, ["取消"]);
  const save = h("button", { class: "btn" }, ["保存"]);
  const apply = h("button", { class: "btn" }, ["应用"]);
  cancel.addEventListener("click", () => overlay.remove());
  // 格式错误时 validateConfig 抛错 → run() toast 提示,弹窗保持打开(编辑状态不丢失)
  save.addEventListener("click", () =>
    void run("保存备份", async () => {
      await bridge.validateConfig(b.path, ta.value);
      await bridge.writeFile(b.path, ta.value);
      notify(`已保存 ${b.name}`, "info");
      overlay.remove();
      onDone();
    }),
  );
  apply.addEventListener("click", () =>
    confirmDialog(`将当前编辑内容应用到「${b.label}」?当前配置会先备份为 .bak-pre-restore-*,确认?`, () => {
      void run("应用备份", async () => {
        await bridge.validateConfig(b.path, ta.value);
        const r = await flows.applyBackupContent(b.targetPath, ta.value);
        notify(`已还原 ${b.label}${r.backup ? `,当前文件已备份 ${bridge.basenamePath(r.backup)}` : ""}`, "info");
        overlay.remove();
        onDone();
      });
    }),
  );
  modal.append(h("div", { class: "modal-footer" }, [cancel, save, apply]));
  overlay.append(modal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.append(overlay);
  void run("读取备份", async () => {
    ta.value = await bridge.readFile(b.path);
    syncGutter();
  });
}

/** 重命名备份弹窗:校验名称(保留 .bak- 前缀、不含路径分隔符、不与现有文件冲突)。 */
function openRenameModal(b: BackupRow, onDone: () => void): void {
  const overlay = h("div", { class: "modal-overlay" }, []);
  const input = h("input", { class: "input", type: "text", placeholder: "新的文件名" }, []);
  input.value = b.name;
  const modal = h("div", { class: "modal modal-sm" }, [
    h("h3", {}, ["重命名备份"]),
    h("div", { class: "modal-sub" }, [`文件名需以 ${b.base}.bak- 开头,否则不会出现在备份列表`]),
    input,
  ]);
  const cancel = h("button", { class: "btn btn-ghost" }, ["取消"]);
  const ok = h("button", { class: "btn" }, ["确认"]);
  // 校验失败 throw → run() toast 提示,弹窗保持打开
  const submit = (): void =>
    void run("重命名", async () => {
      const name = input.value.trim();
      if (!name) throw new Error("名称不能为空");
      if (/[/\\]/.test(name)) throw new Error("名称不能包含路径分隔符");
      if (!name.startsWith(`${b.base}.bak-`)) throw new Error(`名称需以 ${b.base}.bak- 开头`);
      await flows.renameBackup(b.path, name);
      notify(`已重命名为 ${name}`, "info");
      overlay.remove();
      onDone();
    });
  cancel.addEventListener("click", () => overlay.remove());
  ok.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
  modal.append(h("div", { class: "modal-footer" }, [cancel, ok]));
  overlay.append(modal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.append(overlay);
}

/** 统一包装异步操作:任何异常都在输出面板可见,不再静默失败。 */
async function run(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    notify(`${label}: ${e}`, "error");
  }
}

// ---------------------------------------------------------------------------
// 运行日志弹窗:节点常驻 hidden host(#log-host),打开时移入弹窗,关闭时移回
// ---------------------------------------------------------------------------

let logOverlay: El | null = null;

function openLogModal(): void {
  if (logOverlay) return;
  const overlay = h("div", { class: "modal-overlay" }, []);
  const logView = $("log-view");
  const output = $("output");
  const closeBtn = h("button", { class: "btn btn-ghost", type: "button" }, ["关闭"]);
  const modal = h("div", { class: "modal log-modal" }, [
    h("div", { class: "log-modal-head" }, [h("h3", {}, ["运行日志"]), logView]),
    output,
    h("div", { class: "modal-footer" }, [closeBtn]),
  ]);
  overlay.append(modal);
  document.body.append(overlay);
  logOverlay = overlay;
  const close = (): void => {
    $("log-host").append(logView, output); // 移回 hidden host,保留日志内容
    overlay.remove();
    logOverlay = null;
  };
  closeBtn.addEventListener("click", close);
  overlayDismissers.set(overlay, close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  output.scrollTop = 0;
}

// ---------------------------------------------------------------------------
// 连接管理:多 profile 列表 + 详情表单(表单节点在 hidden host 与弹层之间移动)
// ---------------------------------------------------------------------------

let profileOverlay: El | null = null;
/** 打开连接管理时的配置快照:关闭弹窗(未保存)时还原,丢弃未保存的编辑。 */
let profileSnapshot: appcfg.AppConfig | null = null;

function renderProfileList(): void {
  const list = document.getElementById("profile-list");
  if (!list) return;
  list.replaceChildren();
  for (const p of config.profiles) {
    const isActive = p.id === config.activeProfileId;
    const row = h("button", {
      class: `profile-row${p.id === editingProfileId ? " selected" : ""}${isActive ? " active" : ""}`,
      type: "button",
    }, [
      h("span", { class: `profile-dot${isActive ? " on" : ""}` }, []),
      h("span", { class: "profile-name" }, [appcfg.effectiveDisplayName(p) || "未命名"]),
      h("span", { class: "profile-host" }, [p.baseUrl ? profileHost(p.baseUrl) : "未配置地址"]),
      ...(isActive ? [h("span", { class: "profile-badge" }, ["当前"])] : []),
      h("span", { class: "profile-chevron" }, [p.id === editingProfileId ? "▾" : "▸"]),
    ]);
    row.addEventListener("click", () => {
      readFields(); // 切走前把当前表单写回上一套,避免未保存的编辑丢失
      editingProfileId = p.id;
      fillFormFromProfile(config.profiles.find((x) => x.id === p.id) ?? p);
      renderProfileList();
    });
    list.append(row);
  }
  const title = document.getElementById("profile-detail-title");
  const cur = editingProfile();
  if (title) title.textContent = cur ? `${appcfg.effectiveDisplayName(cur)} · 详情` : "详情";
  // 正在编辑的就是当前连接时,「设为当前」没有意义
  const setBtn = document.getElementById("btn-set-active") as HTMLElement | null;
  if (setBtn) setBtn.hidden = !!cur && cur.id === config.activeProfileId;
}

// ---------------------------------------------------------------------------
// 「AI 应用门户」:飞书扫码取 API Key(连接管理) + 模型价格(模型列表里的 ¥ 单价)
// ---------------------------------------------------------------------------

/** 当前生效的门户地址:构建期注入(BRAND.portalUrl)优先,其次是用户填过并落盘的 config.portalUrl。 */
function portalBase(): string {
  return (BRAND.portalUrl || config.portalUrl || "").trim();
}

let portalPricingBusy = false;

/** 拉门户模型价格(输入/输出 每 1M tokens;Rust 侧缓存 24h,refresh=true 强制重拉)。
 *  拉不到(未登录/门户不可达)就静默退回 canonical 参考价。 */
async function refreshPortalPricing(refresh = false): Promise<void> {
  const base = portalBase();
  if (!base || portalPricingBusy) return;
  portalPricingBusy = true;
  try {
    const r = await bridge.portalPricing(base, refresh);
    if (r?.ok && r.models && Object.keys(r.models).length > 0) {
      portalPricing = r.models;
      renderModelsList();
    }
  } catch {
    /* 静默:保留现有显示 */
  } finally {
    portalPricingBusy = false;
  }
}

/** 把门户拿到的 Key 填进当前连接表单,并自动走「保存」流程(校验连接 → 拉模型 → 落盘)。 */
function applyPortalKey(base: string, key: string): void {
  config.portalUrl = base;
  const keyEl = $("input-key") as HTMLInputElement;
  keyEl.value = key;
  keyEl.classList.remove("invalid");
  keyEl.removeAttribute("aria-invalid");
  const baseEl = $("input-base") as HTMLInputElement;
  if (!baseEl.value.trim() && BRAND.gatewayUrl) baseEl.value = BRAND.gatewayUrl;
  notify("已从门户获取 API Key,正在验证连接…", "info");
  void refreshPortalPricing(true);
  $("btn-save").click(); // 与手动点「保存」同一条路径:校验 → 去重 → 设为当前 → 拉模型 → 落盘
}

/** 「飞书扫码获取 API Key」弹窗:先试已存门户会话静默取 Key,没有会话才开窗口扫码。 */
function openPortalLogin(): void {
  const defaultPortal = portalBase();
  const overlay = h("div", { class: "modal-overlay" }, []);
  const input = h("input", {
    id: "portal-url-input",
    class: "input",
    type: "text",
    placeholder: "门户地址,如 https://portal.example.com",
    value: defaultPortal,
  }) as HTMLInputElement;
  const status = h("div", { id: "portal-login-status", class: "hint portal-login-status" }, [
    defaultPortal ? "点击「开始登录」:已登录过会直接刷新 Key;否则会打开登录窗口,用飞书扫码即可" : "先填写门户地址,再点「开始登录」",
  ]);
  const start = h("button", { id: "btn-portal-start", class: "btn", type: "button" }, ["开始登录"]) as HTMLButtonElement;
  const cancel = h("button", { class: "btn btn-ghost", type: "button" }, ["取消"]);
  const modal = h("div", { class: "modal modal-sm" }, [
    h("h3", {}, ["飞书扫码获取 API Key"]),
    h("div", { class: "modal-sub" }, ["用飞书扫码登录「AI 应用门户」后,自动读取你在门户里的 API Key 并填入当前连接。"]),
    h("label", { class: "field" }, [h("span", { class: "field-label" }, ["门户地址"]), input]),
    status,
    h("div", { class: "modal-footer" }, [cancel, start]),
  ]);
  overlay.append(modal);
  document.body.append(overlay);
  const close = (): void => overlay.remove();
  cancel.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  input.addEventListener("input", () => input.classList.remove("invalid"));

  start.addEventListener("click", () => {
    const base = input.value.trim();
    if (!base) {
      input.classList.add("invalid");
      input.focus();
      status.textContent = "请填写门户地址";
      return;
    }
    start.disabled = true;
    status.textContent = "正在检查门户会话…";
    void (async () => {
      try {
        const key = await bridge.portalKey(base).catch(() => null);
        if (key) {
          applyPortalKey(base, key);
          close();
          return;
        }
        status.textContent = "请在打开的窗口里用飞书扫码登录…";
        const res = await bridge.portalLogin(base);
        applyPortalKey(base, res.apiKey);
        close();
      } catch (e) {
        status.textContent = `登录未完成:${e}`;
        start.disabled = false;
      }
    })();
  });
}

/** 打开连接管理;表单节点从 hidden host 移入弹层(关闭时移回)。 */
function openProfileModal(): void {
  if (profileOverlay) {
    renderProfileList();
    return;
  }
  profileSnapshot = appcfg.cloneConfig(config);
  const overlay = h("div", { class: "modal-overlay" }, []);
  const modal = h("div", { class: "modal profile-modal" }, [
    h("h3", {}, ["连接管理"]),
    h("div", { class: "modal-sub" }, ["每个 Agent 的「配置 / 同步」都写入当前连接;切换连接后需要重新配置对应 Agent"]),
    h("div", { id: "profile-list", class: "profile-list" }, []),
    h("div", { class: "profile-detail" }, [h("div", { id: "profile-detail-title", class: "profile-detail-title" }, [])]),
    h("div", { class: "modal-footer" }, [
      h("button", { id: "btn-profile-portal", class: "btn btn-ghost", type: "button", title: "用飞书扫码登录「AI 应用门户」,自动获取你的 API Key 并填入当前连接(随后自动保存并验证)" }, ["飞书扫码获取 Key"]),
      h("button", { id: "btn-profile-import", class: "btn btn-ghost", type: "button", title: "读取本机已安装 Agent 配置里的 custom provider,保存为连接配置(保存前会二次确认)" }, ["读取已安装 Agent 配置"]),
      h("button", { id: "btn-profile-new", class: "btn btn-ghost", type: "button" }, ["新建配置"]),
      h("button", { id: "btn-profile-close", class: "btn btn-ghost", type: "button" }, ["关闭"]),
    ]),
  ]);
  overlay.append(modal);
  document.body.append(overlay);
  (modal.querySelector(".profile-detail") as El).append($("conn-panel"));
  $("conn-panel").hidden = false;
  modal.querySelectorAll<HTMLDetailsElement>("details.endpoint-section").forEach((d) => { d.open = false; });
  profileOverlay = overlay;
  overlayDismissers.set(overlay, closeProfileModal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeProfileModal();
  });
  $("btn-profile-close").addEventListener("click", closeProfileModal);
  $("btn-profile-new").addEventListener("click", () => {
    readFields();
    const p = appcfg.blankProfile();
    config.profiles.push(p);
    editingProfileId = p.id;
    fillFormFromProfile(p);
    renderProfileList();
  });
  $("btn-profile-import").addEventListener("click", () => void run("读取已安装 Agent 配置", importProfilesFromAgents));
  $("btn-profile-portal").addEventListener("click", () => openPortalLogin());
  const p = editingProfile();
  if (p) fillFormFromProfile(p);
  renderProfileList();
}

function closeProfileModal(): void {
  if (!profileOverlay) return;
  // 关闭 = 放弃未保存的编辑:恢复打开弹窗时的配置快照(成功保存 / 设为当前 / 删除 / 导入后会刷新快照)。
  // 不再在关闭时静默落盘:未经过「保存」的配置不写 config.json,避免出现「存了但没验证/没生效」的中间态。
  if (profileSnapshot) {
    config = appcfg.cloneConfig(profileSnapshot);
  }
  editingProfileId = config.activeProfileId;
  fillForm(config);
  renderGatewayChip();
  renderProfileList();
  syncOnboarding();
  $("conn-host").appendChild($("conn-panel"));
  $("conn-panel").hidden = true;
  profileOverlay.remove();
  profileOverlay = null;
}

/** 把当前 config 拍成新快照(连接管理里成功保存 / 删除 / 导入之后调用,关闭弹窗时不回滚这些改动)。 */
function syncProfileSnapshot(): void {
  if (profileOverlay) profileSnapshot = appcfg.cloneConfig(config);
}

/** 按当前配置拉起(或重启)Codex 转换代理;profile 切换后必须重跑。 */
async function ensureCodexProxy(): Promise<boolean> {
  // 官方账号模式或 ChatGPT 兼容端点直连时不走本机转换代理:顺手停掉旧进程,避免遗留
  if (config.codexAccount === "official" || appcfg.resolvedCodexBaseUrlSource(config) === "chatgpt") {
    await bridge.proxyStop().catch(() => {});
    return false;
  }
  if (!(config.codexProxy?.enabled ?? true) || !config.baseUrl) return false;
  try {
    const codexHome = await bridge.codexHome();
    const st = await bridge.proxyStart(
      config.codexProxy?.port ?? 17321,
      config.baseUrl,
      CODX_PROXY_CONVERT_PATTERN,
      await bridge.joinPath(codexHome, "models.json"),
    );
    if (st.hijackWarning) console.warn("[codex-proxy]", st.hijackWarning);
    return true;
  } catch {
    // 启动失败不阻塞 UI;是否成功由返回值告知调用方
    return false;
  }
}

/** 保存前查重:同 Base URL + 同 API Key 的其它 profile(名称/显示名不同也算同一个)。
 *  命中时弹二次确认,同意就把重复项合并成一条(保留已有配置id/名称,补全它缺失的端点)。
 *  返回 false = 用户取消保存。 */
async function resolveDuplicateBeforeSave(): Promise<boolean> {
  const cur = editingProfile();
  if (!cur) return true;
  const dup = appcfg.findDuplicateProfile(config.profiles, cur, cur.id);
  if (!dup) return true;
  const ok = await confirmDialogAsync(
    {
      title: `已存在相同 Base URL 与 API Key 的配置「${appcfg.effectiveDisplayName(dup)}」`,
      bullets: [
        "配置名 / 显示名不同也算重复",
        "合并为一条配置：保留已有配置，补全它缺少的端点（不再新建）",
      ],
    },
    "合并",
    "取消",
  );
  if (!ok) {
    notify("未保存:与现有配置重复(Base URL 与 API Key 相同)", "info");
    return false;
  }
  const merged = appcfg.mergeProfileFields(dup, cur);
  config.profiles = config.profiles
    .map((p) => (p.id === merged.id ? merged : p))
    .filter((p) => p.id !== cur.id);
  editingProfileId = merged.id;
  fillFormFromProfile(merged);
  log([`已合并重复配置:保留「${appcfg.effectiveDisplayName(merged)}」(与「${appcfg.effectiveDisplayName(cur)}」的 Base URL 与 API Key 相同)`]);
  return true;
}

/** 提交正在编辑的配置:校验 → 去重合并 → 设为当前 → (test) 拉取模型验证连接 → 落盘 → 刷新界面。 */
async function commitEditingProfile(opts: { test: boolean }): Promise<boolean> {
  readFields();
  const errs = validateForm();
  if (errs.length > 0) {
    showFormErrors(errs);
    return false;
  }
  if (!(await resolveDuplicateBeforeSave())) return false;
  const prevActiveId = config.activeProfileId;
  const targetId = editingProfileId;
  config = appcfg.applyProfile(config, targetId);
  editingProfileId = config.activeProfileId;
  await persistConfig();
  let fetchErr: unknown = null;
  if (opts.test) {
    try {
      await fetchAndRenderModels();
    } catch (e) {
      fetchErr = e;
    }
  }
  if (fetchErr) {
    // 连接验证失败:当前连接退回保存前那条(新配置仍保存在列表里,修好后再点「保存」);
    // 表单停在出错这条上,方便继续改。
    if (prevActiveId && prevActiveId !== targetId && config.profiles.some((p) => p.id === prevActiveId)) {
      config = appcfg.applyProfile(config, prevActiveId);
    }
    editingProfileId = targetId;
    const target = config.profiles.find((p) => p.id === targetId);
    if (target) fillFormFromProfile(target);
  } else {
    fillForm(config);
  }
  await persistConfig().catch(() => {});
  renderGatewayChip();
  renderProfileList();
  syncOnboarding();
  syncProxyEndpointHint();
  void detectAgentConfigs();
  void ensureCodexProxy();
  void flows.ensureClaudeProxy(config).catch((e) => console.warn("[claude-proxy]", e));
  syncProfileSnapshot();
  if (fetchErr) throw fetchErr;
  return true;
}

/** 本机 Axon 自己写进 Agent 配置的转换代理地址(Codex / Claude 代理):读取 Agent 配置导入时跳过。 */
function isAxonLocalProxyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && host !== "::1") return false;
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const ports = new Set([
      String(config.codexProxy?.port ?? CODX_PROXY_DEFAULT_PORT),
      String(config.claudeProxy?.port ?? CLAUDE_PROXY_DEFAULT_PORT),
    ]);
    return ports.has(port);
  } catch {
    return false;
  }
}

/** 读取已安装 Agent 的 custom provider → 二次确认 → 保存为连接配置(重复项合并进已有配置)。 */
async function importProfilesFromAgents(): Promise<void> {
  readFields();
  const invs = await flows.agentInventories(config);
  const candidates = collectImportCandidates(invs, { skipUrl: isAxonLocalProxyUrl });
  if (candidates.length === 0) {
    notify("未在已安装 Agent 的配置里找到可导入的 custom provider(Base URL 与 API Key 齐全)", "error");
    return;
  }
  const plans = candidates.map((c) => ({ cand: c, dup: findDuplicateProfileForCandidate(config.profiles, c) }));
  const bullets: string[] = [];
  plans.forEach(({ cand, dup }, i) => {
    const parts = [`${i + 1}) 「${cand.provider}」 ${cand.baseUrl}`];
    parts.push(`来源：${cand.sources.map((s) => s.label).join("、")}${cand.active ? "（当前使用）" : ""}`);
    if (cand.anthropicBaseUrl) parts.push(`Anthropic 端点（推导）：${cand.anthropicBaseUrl}`);
    if (cand.chatgptBaseUrl && cand.chatgptBaseUrl !== cand.baseUrl) parts.push(`ChatGPT 兼容端点（推导）：${cand.chatgptBaseUrl}`);
    if (dup) parts.push(`与现有配置「${appcfg.effectiveDisplayName(dup)}」相同（Base URL 与 API Key 一致）→ 合并进该配置,不新建`);
    bullets.push(parts.join(" · "));
  });
  const activeEmpty = !config.baseUrl || !config.apiKey;
  const ok = await confirmDialogAsync(
    {
      title: `从已安装 Agent 读取到 ${candidates.length} 条自定义 provider 配置`,
      bullets,
      note: activeEmpty ? "将保存为连接配置并设为当前连接" : "将保存为连接配置（不切换当前连接）",
    },
    "导入并保存",
    "取消",
  );
  if (!ok) return;

  const importedIds: string[] = [];
  for (const { cand, dup } of plans) {
    if (dup) {
      const merged = mergeCandidateIntoProfile(dup, cand);
      config.profiles = config.profiles.map((p) => (p.id === merged.id ? merged : p));
      importedIds.push(merged.id);
    } else {
      const p = candidateToProfile(cand);
      p.provider = appcfg.uniqueProviderName(config.profiles, cand.provider);
      config.profiles.push(p);
      importedIds.push(p.id);
    }
  }
  const activeIdx = plans.findIndex((pl) => pl.cand.active);
  const primaryId = importedIds[activeIdx >= 0 ? activeIdx : 0];
  if (activeEmpty) {
    config = appcfg.applyProfile(config, primaryId);
    editingProfileId = config.activeProfileId;
    fillForm(config);
  } else {
    editingProfileId = primaryId;
    const primary = config.profiles.find((p) => p.id === primaryId);
    if (primary) fillFormFromProfile(primary);
  }
  renderProfileList();
  await persistConfig();
  if (activeEmpty) {
    try {
      await fetchAndRenderModels();
    } catch (e) {
      notify(`已导入配置,但连接验证失败: ${e}`, "error");
    }
  }
  await persistConfig().catch(() => {});
  renderGatewayChip();
  renderProfileList();
  syncOnboarding();
  syncProxyEndpointHint();
  void detectAgentConfigs();
  if (activeEmpty) {
    void ensureCodexProxy();
    void flows.ensureClaudeProxy(config).catch((e) => console.warn("[claude-proxy]", e));
  }
  syncProfileSnapshot();
  log([`已从已安装 Agent 导入 ${importedIds.length} 条连接配置`, ...plans.map((pl, i) => `  ${i + 1}) ${pl.cand.provider} · ${pl.cand.baseUrl}`)]);
  notify(`已保存 ${importedIds.length} 条连接配置`, "info");
}

// ---------------------------------------------------------------------------
// Agent 配置状态弹窗:把原始状态行翻译成「结论 + 字段」,原始输出折叠在底部
// ---------------------------------------------------------------------------

const STATUS_LABELS: Record<string, string> = {
  "Codex home": "配置目录",
  "Reasonix home": "配置目录",
  "dsh home": "配置目录",
  "Grok home": "配置目录",
  "Hermes home": "配置目录",
  "Pi 配置": "配置目录",
  "omp 配置目录": "配置目录",
  "OpenCode 配置目录": "配置目录",
  "Claude 配置": "配置文件",
  "config.toml": "主配置",
  "config.yaml": "主配置",
  "settings.yaml": "主配置",
  "settings.json": "主配置",
  "models.json": "模型文件",
  "models.yml": "模型文件",
  "auth.json": "登录凭据",
  ".credentials.yaml": "凭据文件",
  "ANTHROPIC_BASE_URL": "接口地址",
  "ANTHROPIC_AUTH_TOKEN": "鉴权 Token",
  "ANTHROPIC_MODEL": "主模型",
  "model_provider": "模型提供方",
  "model": "默认模型",
  "model_catalog_json": "模型目录",
  "provider 段": "Provider 配置",
  "转换代理": "Codex 转换代理",
  "baseURL": "接口地址",
  "base_url": "接口地址",
  "api_key": "API Key",
  "api_key_env": "API Key 环境变量",
  "默认模型": "默认模型",
  "传输": "传输协议",
  "model.provider": "默认 Provider",
  "model.default": "默认模型",
  "model.base_url": "模型端点",
  "defaultProvider": "默认 Provider",
  "defaultModel": "默认模型",
  "modelRoles.default": "默认模型角色",
};

function statusLabel(key: string): string {
  if (/^(?:\S+ )?CLI$/.test(key)) return "命令行工具";
  if (STATUS_LABELS[key]) return STATUS_LABELS[key];
  const provider = /^provider (.+)$/.exec(key);
  if (provider) return `Provider「${provider[1]}」`;
  return key;
}

const STATUS_OK = ["已配置", "已设置", "已写入", "已接入", "运行中", "存在", "是"];
const STATUS_WARN = ["未检测到", "未配置", "未设置", "未写入", "未运行", "未找到", "未在", "不存在", "缺失", "否"];

/** 状态行里属于开发者细节的措辞转成用户能读的说法。 */
function friendlyStatusValue(key: string, value: string): string {
  if (key === "models.json" && /^\d+ 条\(list /.test(value)) {
    return value.replace("条(list ", "条(可见 ").replace(" / hide ", " / 隐藏 ").replace(/;超出会让客户端模型列表渲染错乱/, "");
  }
  return value;
}

/** 值开头(含括号内)的状态词转成彩色标签,其余部分保留为说明。 */
function statusValueEl(value: string): (El | string)[] {
  if (!value) return ["—"];
  const paren = /^[（(]([^()（）]+)[)）]$/.exec(value);
  const probe = paren ? paren[1] : value;
  for (const [words, kind] of [[STATUS_OK, "ok"], [STATUS_WARN, "warn"]] as const) {
    for (const w of words) {
      if (probe !== w && !probe.startsWith(w)) continue;
      const rest = probe
        .slice(w.length)
        .replace(/^[(:：,，!！\s]+/, "")
        .replace(/[)）!！\s]+$/, "")
        .trim();
      return [h("span", { class: `status-tag status-tag-${kind}` }, [w]), ...(rest ? [rest] : [])];
    }
  }
  return [value];
}

type StatusRow = { key: string; value: string; sub: boolean };

function parseStatusLines(lines: string[]): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const raw of lines) {
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const m = /^(\s*)([^:：]+)[:：]\s*(.*)$/.exec(line);
      if (!m || m[2].trim().length > 40) {
        rows.push({ key: "", value: line.trim(), sub: /^\s+/.test(line) });
        continue;
      }
      rows.push({ key: m[2].trim(), value: m[3].trim(), sub: m[1].length > 0 });
    }
  }
  return rows;
}

function statusRowsEl(rows: StatusRow[]): El {
  const wrap = h("div", { class: "status-rows" }, []);
  for (const r of rows) {
    if (!r.key) {
      wrap.append(h("div", { class: `status-row status-row-note${r.sub ? " sub" : ""}` }, [h("div", { class: "status-row-val" }, [r.value])]));
      continue;
    }
    wrap.append(
      h("div", { class: `status-row${r.sub ? " sub" : ""}` }, [
        h("div", { class: "status-row-key", title: r.key }, [statusLabel(r.key)]),
        h("div", { class: "status-row-val" }, statusValueEl(friendlyStatusValue(r.key, r.value))),
      ]),
    );
  }
  return wrap;
}

function statusSummary(tool: string, chk: Awaited<ReturnType<typeof flows.detectAgentConfig>>): El {
  const wrap = h("div", { class: "status-summary" }, []);
  const wantsOfficial = tool === "codex" && config.codexAccount === "official";
  const appliedOfficial = tool === "codex" && chk.mode === "official";
  if (wantsOfficial || appliedOfficial) {
    const ok = wantsOfficial && appliedOfficial && chk.state === "ok";
    wrap.append(h("span", { class: `status-badge status-badge-${ok ? "ok" : "stale"}` }, [ok ? "官方账号" : "配置待更新"]));
    return wrap;
  }
  const kind = chk.state;
  const text = chk.state === "ok"
    ? "已接入当前网关"
    : chk.state === "stale"
      ? "配置待更新"
      : "未接入当前网关";
  wrap.append(h("span", { class: `status-badge status-badge-${kind}` }, [text]));
  // 只保留有信息量的行:接口一行、不一致时才列期望/鉴权(一致时不再重复"鉴权一致")
  if (chk.baseUrl) {
    wrap.append(h("div", { class: "status-summary-line" }, [h("span", { class: "status-summary-label" }, ["接口"]), h("code", {}, [chk.baseUrl])]));
  }
  if (chk.state === "stale" && chk.expectedBaseUrl) {
    wrap.append(h("div", { class: "status-summary-line" }, [h("span", { class: "status-summary-label" }, ["期望"]), h("code", {}, [chk.expectedBaseUrl])]));
  }
  if (!chk.keyMatches) {
    wrap.append(
      h("div", { class: "status-summary-line" }, [
        h("span", { class: "status-summary-label" }, ["鉴权"]),
        h("span", {}, [chk.baseUrl ? "与当前连接不一致" : "未写入"]),
      ]),
    );
  }
  // Claude 特有:文件不是严格 JSON 时,客户端会整份跳过(端点再对也没用)
  if (chk.note) {
    wrap.append(
      h("div", { class: "status-summary-line status-summary-warn" }, [
        h("span", { class: "status-summary-label" }, ["注意"]),
        h("span", {}, [chk.note]),
      ]),
    );
  }
  return wrap;
}

// ---------------------------------------------------------------------------
// Agent 配置编辑器:行号 + 保存前格式校验(JSON/JSONC/TOML/YAML/ENV)
// ---------------------------------------------------------------------------

const FORMAT_LABEL: Record<flows.AgentConfigFormat, string> = {
  json: "JSON",
  jsonc: "JSON(允许注释)",
  toml: "TOML",
  yaml: "YAML",
  dotenv: "ENV",
};

type EditorError = { message: string; line?: number; column?: number };

function validateConfigText(format: flows.AgentConfigFormat, text: string): EditorError | null {
  if (!text.trim()) return { message: "内容为空" };
  try {
    if (format === "json") JSON.parse(text);
    else if (format === "jsonc") parseJsonc(text);
    else if (format === "toml") parseToml(text);
    else if (format === "yaml") {
      const doc = parseYamlDocument(text);
      if (doc.errors.length > 0) {
        const e = doc.errors[0];
        const pos = e.linePos?.[0];
        return { message: e.message, line: pos?.line, column: pos?.col };
      }
    } else {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#")) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) return { message: "不是 KEY=VALUE 形式", line: i + 1 };
      }
    }
    return null;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const lineCol = /line (\d+) column (\d+)/i.exec(message);
    if (lineCol) return { message, line: Number(lineCol[1]), column: Number(lineCol[2]) };
    const pos = /position (\d+)/i.exec(message);
    if (pos) {
      const before = text.slice(0, Number(pos[1]));
      const line = before.split("\n").length;
      return { message, line, column: Number(pos[1]) - before.lastIndexOf("\n") };
    }
    const lineOnly = /line (\d+)/i.exec(message);
    return { message, line: lineOnly ? Number(lineOnly[1]) : undefined };
  }
}

/** 打开某个 Agent 的配置编辑器(多文件用页签切换,未保存的编辑在页签间保留)。 */
async function openAgentEditor(tool: string, name: string): Promise<void> {
  let files: flows.AgentConfigFile[];
  try {
    files = await flows.agentConfigFiles(tool);
  } catch (e) {
    notify(`读取 ${name} 配置失败: ${e}`, "error");
    return;
  }
  if (files.length === 0) {
    notify(`${name} 没有可编辑的配置文件`, "error");
    return;
  }
  clearOverlays();
  const state = files.map((f) => ({ ...f }));
  let active = -1; // loadTab 之前没有「当前文件」,避免用空 textarea 覆盖刚读到的内容

  const tabs = h("div", { class: "cfg-editor-tabs" }, []);
  const pathLine = h("div", { class: "cfg-editor-path hint" }, []);
  const gutter = h("pre", { class: "cfg-editor-gutter", "aria-hidden": "true" }, []);
  const ta = h("textarea", {
    class: "cfg-code-editor",
    spellcheck: "false",
    wrap: "off",
    autocapitalize: "off",
    autocomplete: "off",
  }, []);
  const err = h("div", { class: "cfg-editor-error", role: "alert", hidden: "hidden" }, []);
  const footerHint = h("span", { class: "cfg-editor-hint" }, []);
  const saveBtn = h("button", { class: "btn", type: "button" }, ["保存"]);
  const closeBtn = h("button", { class: "btn btn-ghost", type: "button" }, ["关闭"]);

  const overlay = h("div", { class: "modal-overlay" }, []);
  const modal = h("div", { class: "modal cfg-editor-modal" }, [
    h("h3", {}, [`${name} · 配置编辑`]),
    ...(state.length > 1 ? [tabs] : []),
    pathLine,
    h("div", { class: "cfg-editor-wrap" }, [gutter, ta]),
    err,
    h("div", { class: "modal-footer" }, [footerHint, closeBtn, saveBtn]),
  ]);
  overlay.append(modal);
  document.body.append(overlay);
  const close = (): void => overlay.remove();
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });

  const syncGutter = (): void => {
    const n = ta.value.split("\n").length;
    let nums = "";
    for (let i = 1; i <= n; i++) nums += (i === 1 ? "" : "\n") + i;
    gutter.textContent = nums;
    gutter.scrollTop = ta.scrollTop;
  };
  const clearError = (): void => {
    ta.classList.remove("invalid");
    err.hidden = true;
    err.textContent = "";
  };
  const loadTab = (i: number): void => {
    if (active >= 0) state[active].text = ta.value;
    active = i;
    ta.value = state[i].text;
    pathLine.textContent = state[i].path;
    pathLine.title = state[i].path;
    footerHint.textContent = `保存前校验 ${FORMAT_LABEL[state[i].format]} 格式`;
    [...tabs.querySelectorAll<HTMLElement>(".cfg-editor-tab")].forEach((b, idx) => b.classList.toggle("active", idx === i));
    clearError();
    syncGutter();
    ta.scrollTop = 0;
    gutter.scrollTop = 0;
    ta.focus();
  };

  state.forEach((f, i) => {
    const tab = h("button", { class: "cfg-editor-tab", type: "button", title: f.path }, [f.label]);
    tab.addEventListener("click", () => loadTab(i));
    tabs.append(tab);
  });
  if (state.length > 1) tabs.firstElementChild?.classList.add("active");

  ta.addEventListener("input", () => {
    syncGutter();
    clearError();
  });
  ta.addEventListener("scroll", () => {
    gutter.scrollTop = ta.scrollTop;
  });
  ta.addEventListener("keydown", (ev) => {
    if (ev.key !== "Tab") return;
    ev.preventDefault();
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    ta.value = ta.value.slice(0, start) + "  " + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + 2;
    syncGutter();
    clearError();
  });

  saveBtn.addEventListener("click", () => {
    const file = state[active];
    const problem = validateConfigText(file.format, ta.value);
    if (problem) {
      ta.classList.add("invalid");
      err.hidden = false;
      const where = problem.line
        ? `(第 ${problem.line} 行${problem.column ? `,第 ${problem.column} 列` : ""})`
        : "";
      err.textContent = `${FORMAT_LABEL[file.format]} 格式错误${where}:${problem.message}`;
      ta.focus();
      return;
    }
    void (async () => {
      try {
        const w = await bridge.writeWithBackup(file.path, ta.value);
        state[active].text = ta.value;
        clearError();
        notify(`${name} · ${file.label} 已保存${w.backup ? `(备份: ${w.backup})` : ""}`, "info");
        void detectAgentConfigOne(tool);
        if (focusedAgent?.tool === tool) void loadAgentDetail(focusedAgent);
      } catch (e) {
        err.hidden = false;
        err.textContent = `保存失败: ${e}`;
      }
    })();
  });

  loadTab(0);
}

function bind(): void {
  // 「⋯」菜单:点任意空白处、滚动容器、窗口缩放时关闭(ESC 在 boot 的全局处理器里关闭)
  document.addEventListener("click", () => closeToolMenus());
  window.addEventListener("scroll", () => closeToolMenus(), true);
  window.addEventListener("resize", () => closeToolMenus());

  // 蒙层引导:跳到表单字段并聚焦
  document.addEventListener("click", (ev) => {
    const hit = (ev.target as Element | null)?.closest?.("[data-focus]") as HTMLElement | null;
    if (!hit) return;
    const input = document.getElementById(hit.dataset.focus ?? "");
    input?.scrollIntoView({ block: "center", behavior: "smooth" });
    (input as HTMLInputElement | null)?.focus();
  });

  // 批量升级:升级全部可升级的 agent(各按现有安装方式)
  $("btn-upgrade-all").addEventListener("click", () => {
    const names = [...updStatus.entries()].filter(([, s]) => s.updateAvailable).map(([n]) => n);
    if (names.length === 0) return;
    confirmDialog(
      {
        title: `升级 ${names.length} 个 Agent？`,
        bullets: [`${names.join("、")}`, "按各自现有安装方式执行"],
        note: "过程日志可在右上角「设置 → 运行日志」查看",
      },
      () => {
      void runUpgrade(names);
    });
  });

  // 新手引导条关闭按钮(本次会话内隐藏)
  $("guide-close").addEventListener("click", () => {
    guideDismissed = true;
    const banner = document.getElementById("guide-banner");
    if (banner) banner.style.display = "none";
  });

  // 左侧模型列表搜索:按 id / owned_by 即时过滤(网关全量视图与 Agent 聚焦视图都生效)
  const modelSearchEl = document.getElementById("model-search") as HTMLInputElement | null;
  modelSearchEl?.addEventListener("input", () => {
    modelSearchQuery = modelSearchEl.value.trim().toLowerCase();
    renderModelsList();
  });

  // 模型勾选:全选 / 全不选;选的是要写进各 Agent 的模型(列表本身始终是全量)
  $("btn-models-all").addEventListener("click", () => selectAllModels(true));
  $("btn-models-none").addEventListener("click", () => selectAllModels(false));

  // 模型列表侧边栏宽度拖动 + 记忆
  initModelsPaneResize();
  // 侧边栏宽度变化(拖动/窗口缩放)后重算每行元数据的折叠
  const modelsListEl = document.getElementById("models-list");
  if (modelsListEl && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => collapseModelRowMeta()).observe(modelsListEl);
  }

  // 「保存」= 旧的「连接并保存」+「保存」合并:校验 → 去重合并 → 设为当前 → 拉取模型验证连接 → 落盘。
  $("btn-save").addEventListener("click", () =>
    run("保存连接", async () => {
      if (!(await commitEditingProfile({ test: true }))) return;
      notify(`已保存并切换到「${appcfg.effectiveDisplayName(config)}」`, "info");
    }),
  );

  $("btn-set-active").addEventListener("click", () =>
    run("设为当前连接", async () => {
      if (!(await commitEditingProfile({ test: false }))) return;
      notify(`当前连接已切换为「${appcfg.effectiveDisplayName(config)}」`, "info");
    }),
  );

  $("btn-del-config").addEventListener("click", () => {
    const p = editingProfile();
    if (!p) return;
    // 至少保留一套连接(完整校验在保存/切换时做;这里不允许把列表删空)
    if (config.profiles.length <= 1) {
      notify("至少保留一套连接配置,无法删除最后一套", "error");
      return;
    }
    confirmDialog(`将删除连接「${appcfg.effectiveDisplayName(p)}」;各 Agent 已写入的配置不受影响。`, () => {
      void run("删除连接", async () => {
        const wasActive = p.id === config.activeProfileId;
        config.profiles = config.profiles.filter((x) => x.id !== p.id);
        editingProfileId = config.profiles[0].id;
        if (wasActive) config = appcfg.applyProfile(config, editingProfileId);
        fillFormFromProfile(editingProfile() ?? config.profiles[0]);
        await persistConfig();
        renderGatewayChip();
        renderProfileList();
        if (wasActive) {
          await fetchAndRenderModels().catch(() => {});
          void ensureCodexProxy();
          void flows.ensureClaudeProxy(config).catch((e) => console.warn("[claude-proxy]", e));
        }
        syncProxyEndpointHint();
        void detectAgentConfigs();
        syncProfileSnapshot();
        notify("连接已删除", "info");
        syncOnboarding();
      });
    }, "删除", "取消", "btn-danger-solid");
  });

  $("btn-fetch").addEventListener("click", () => {
    $("btn-save").click();
  });

  // 每个 Agent 的「详情」:配置详情弹窗(状态 + 已配置模型);「编辑配置文件」沿旧逻辑打开编辑器
  for (const spec of toolSpecs) {
    document.getElementById(`btn-${spec.id}-detail`)?.addEventListener("click", () => void openAgentDetail(spec.id, spec.name));
    document.getElementById(`btn-${spec.id}-edit`)?.addEventListener("click", () => void openAgentEditor(spec.id, spec.name));
  }


  $("btn-codex-config").addEventListener("click", () =>
    void run("Codex 配置", async () => {
      readFields();
      if (config.codexAccount === "official") {
        await bridge.proxyStop().catch(() => {});
        const r = await flows.configureCodex(config, []);
        log(["—— Codex 官方账号 ——", ...r.lines]);
        notifyApplied("Codex", r);
        await persistConfig().catch(() => {});
        syncCodexAccountToggle();
        syncProxyEndpointHint();
        await detectAgentConfigOne("codex");
        await promptClientRestart();
        return;
      }
      if (!validateProvider()) return;
      const ids = await ensureModels();
      if (!ids) return;
      // 可见模型超上限时先让用户在上限内挑选(取消则中止)
      const listed = await resolveCodexListed(ids);
      if (!listed) return;
      const source = await openCodexEndpointModal(config);
      if (!source) return;
      config.codexBaseUrlSource = source;
      const r = await flows.configureCodex(config, ids, listed);
      log(r.lines);
      notifyApplied("Codex", r);
      rememberCodexChoice(listed, ids);
      await persistConfig().catch(() => {});
      syncCodexAccountToggle();
      syncProxyEndpointHint();
      await detectAgentConfigOne("codex");
      await promptClientRestart();
    }),
  );

  // 主动改选(不依赖超上限触发):只写 models.json 的可见性,不动 config.toml
  $("btn-codex-models").addEventListener("click", () =>
    void run("Codex 选择可见模型", async () => {
      readFields();
      if (!validateProvider()) return;
      const ids = await ensureModels();
      if (!ids) return;
      const lp = await flows.codexListedPlan(config, ids, codexMemory());
      const sel = await openCodexModelPicker(ids, lp.listed, CODX_MAX_LISTED_MODELS, lp.defaultModel);
      if (!sel) return;
      rememberCodexChoice(sel, ids);
      if (await applyOnePlan("codex", "Codex", await flows.planRefreshCodex(config, ids, sel))) {
        await persistConfig().catch(() => {}); // 记住本 profile 的可见集合选择
      }
    }),
  );

  $("btn-codex-restore").addEventListener("click", () => openRestoreModal("codex"));

  $("btn-reasonix-config").addEventListener("click", () =>
    confirmDialog({
      title: "更新 Reasonix 的接入配置？",
      bullets: ["写入 config.toml / .env 的 provider、鉴权与模型字段", "其它设置保留", "文件被外部改动过时自动备份（.bak-*）"],
    }, () => {
      void run("Reasonix 配置", async () => {
        readFields();
        if (!validateProvider()) return;
        const ids = await ensureModels();
        if (!ids) return;
        const r = await flows.configureReasonix(config, ids);
        log(r.lines);
        notifyApplied("Reasonix", r);
        void detectAgentConfigOne("reasonix");
      });
    }),
  );

  $("btn-reasonix-restore").addEventListener("click", () => openRestoreModal("reasonix"));

  $("btn-reasonix-token").addEventListener("click", () =>
    confirmDialog({ title: "生成新的 Reasonix 鉴权 Token？", bullets: ["写入 [serve] 段，覆盖旧 Token", "文件被外部改动过时自动备份（.bak-*）"] }, () => {
      void run("生成 Token", async () => {
        const r = await flows.generateReasonixAuth();
        log(r.lines);
        notify("已生成新的 Reasonix 鉴权 Token 并写入配置", "info");
      });
    }),
  );

  $("btn-reasonix-authoff").addEventListener("click", () =>
    confirmDialog({ title: "关闭 Reasonix 鉴权？", bullets: ["改回 auth_mode=none 并移除 token"] }, () => {
      void run("关闭鉴权", async () => {
        const r = await flows.disableReasonixAuth();
        log(r.lines);
        notify("已关闭 Reasonix 鉴权（auth_mode=none）", "info");
      });
    }),
  );

  $("btn-dsh-config").addEventListener("click", () =>
    confirmDialog({
      title: "更新 dsh 的接入配置？",
      bullets: ["写入 settings.yaml / .credentials.yaml 的 provider、鉴权与模型字段", "其它设置保留", "文件被外部改动过时自动备份（.bak-*）"],
    }, () => {
      void run("dsh 配置", async () => {
        readFields();
        if (!validateProvider()) return;
        const ids = await ensureModels();
        if (!ids) return;
        const r = await flows.configureDsh(config, ids);
        log(r.lines);
        notifyApplied("DeepSeek Harness (dsh)", r);
        void detectAgentConfigOne("dsh");
      });
    }),
  );

  $("btn-dsh-restore").addEventListener("click", () => openRestoreModal("dsh"));

  $("btn-grok-config").addEventListener("click", () =>
    confirmDialog({
      title: "更新 Grok 的接入配置？",
      bullets: [
        "写入 config.toml 的 [model_providers.<name>] 与每模型 [model.<id>] 块",
        "API Key 以明文写入 provider 块（grok 不读 home .env）",
        "其它设置保留；文件被外部改动过时自动备份（.bak-*）",
      ],
    }, () => {
      void run("grok 配置", async () => {
        readFields();
        if (!validateProvider()) return;
        const ids = await ensureModels();
        if (!ids) return;
        const r = await flows.configureGrok(config, ids);
        log(r.lines);
        notifyApplied("Grok", r);
        void detectAgentConfigOne("grok");
      });
    }),
  );

  $("btn-grok-restore").addEventListener("click", () => openRestoreModal("grok"));

  // WorkBuddy / CodeBuddy:models.json 自定义模型条目(vendor 作为归属标记)
  const buddyConfig = (kind: "workbuddy" | "codebuddy", label: string) => () =>
    confirmDialog(
      {
        title: `更新 ${label} 的自定义模型配置？`,
        bullets: [
          `在 ~/.${kind}/models.json 写入 vendor 为本工具显示名的模型条目（/chat/completions 地址 + 明文 API Key + 思考档位）`,
          "同 id 的外部条目跳过（不覆盖你自己写的）；其它条目保留",
          "文件被外部改动过时自动备份（.bak-*）",
        ],
      },
      () => {
        void run(`${label} 配置`, async () => {
          readFields();
          if (!validateProvider()) return;
          const ids = await ensureModels();
          if (!ids) return;
          const r = await flows.configureBuddy(kind, config, ids);
          log(r.lines);
          notifyApplied(label, r);
          void detectAgentConfigOne(kind);
        });
      },
    );

  $("btn-workbuddy-config").addEventListener("click", buddyConfig("workbuddy", "WorkBuddy"));
  $("btn-codebuddy-config").addEventListener("click", buddyConfig("codebuddy", "CodeBuddy"));
  $("btn-workbuddy-restore").addEventListener("click", () => openRestoreModal("workbuddy"));
  $("btn-codebuddy-restore").addEventListener("click", () => openRestoreModal("codebuddy"));

  $("btn-hermes-config").addEventListener("click", () =>
    confirmDialog(
      {
        title: "更新 Hermes 的接入配置？",
        bullets: [
          "写入 config.yaml 的 providers.<name>（base_url / api_key 明文 / chat_completions + 每模型 context_length、supports_vision）",
          "model.provider / model.default 指向本网关；auxiliary 槽位与 fallback_providers 不动",
          "文件被外部改动过时自动备份（.bak-*）",
        ],
      },
      () => {
        void run("Hermes 配置", async () => {
          readFields();
          if (!validateProvider()) return;
          const ids = await ensureModels();
          if (!ids) return;
          const r = await flows.configureHermes(config, ids);
          log(r.lines);
          notifyApplied("Hermes", r);
          void detectAgentConfigOne("hermes");
        });
      },
    ),
  );
  $("btn-hermes-restore").addEventListener("click", () => openRestoreModal("hermes"));

  $("btn-claude-config").addEventListener("click", () => openClaudeConfigModal());

  $("btn-claude-restore").addEventListener("click", () => openRestoreModal("claude"));

  $("btn-pi-config").addEventListener("click", () =>
    confirmDialog({
      title: "更新 Pi 的接入配置？",
      bullets: ["写入 models.json / settings.json 的 provider、鉴权与模型字段", "其它设置保留", "文件被外部改动过时自动备份（.bak-*）"],
    }, () => {
      void run("Pi 配置", async () => {
        readFields();
        if (!validateProvider()) return;
        const ids = await ensureModels();
        if (!ids) return;
        const r = await flows.configurePi(config, ids);
        log(r.lines);
        notifyApplied("Pi agent", r);
        void detectAgentConfigOne("pi");
      });
    }),
  );

  $("btn-pi-restore").addEventListener("click", () => openRestoreModal("pi"));

  $("btn-omp-config").addEventListener("click", () =>
    confirmDialog({
      title: "更新 omp 的接入配置？",
      bullets: [
        "写入 models.yml / config.yml 的 provider、鉴权与模型字段",
        "DeepSeek 模型应用官方特配（thinking 等级 + 完整 compat）",
        "其它设置保留；文件被外部改动过时自动备份（.bak-*）",
      ],
    }, () => {
      void run("omp 配置", async () => {
        readFields();
        if (!validateProvider()) return;
        const ids = await ensureModels();
        if (!ids) return;
        const r = await flows.configureOmp(config, ids);
        log(r.lines);
        notifyApplied("Oh My Pi", r);
        void detectAgentConfigOne("omp");
      });
    }),
  );

  $("btn-omp-restore").addEventListener("click", () => openRestoreModal("omp"));

  $("btn-opencode-config").addEventListener("click", () =>
    confirmDialog(
      {
        title: "更新 OpenCode 的接入配置？",
        bullets: [
          "写入 ~/.config/opencode/opencode.json（provider 块 + 默认 model）与 ~/.local/share/opencode/auth.json（密钥，0600）",
          "其它设置保留；opencode.json 被外部改动过时自动备份（.bak-*）",
        ],
      },
      () => {
        void run("OpenCode 配置", async () => {
          readFields();
          if (!validateProvider()) return;
          const ids = await ensureModels();
          if (!ids) return;
          const r = await flows.configureOpenCode(config, ids);
          log(r.lines);
          notifyApplied("OpenCode", r);
          void detectAgentConfigOne("opencode");
        });
      },
    ),
  );

  $("btn-opencode-restore").addEventListener("click", () => openRestoreModal("opencode"));

  // ---- 刷新模型(仅更新模型列表):先算变更 → 展示确认 → 写入;不改 base_url/密钥/默认模型 ----

  /** 执行单个刷新计划:跳过/无变化直接记日志,否则确认后写入。返回是否真的写盘。 */
  const applyOnePlan = async (agent: string, label: string, p: flows.ModelsRefreshPlan): Promise<boolean> => {
    if (p.skip || p.changes.length === 0) {
      notify(`${label}: ${p.skip ?? "模型列表已是最新,无变化"}`, "info");
      return false;
    }
    const ok = await confirmDialogAsync({
      title: `仅更新 ${label} 的模型列表？`,
      bullets: ["只写模型相关配置，不改 base_url / 密钥 / 默认模型", "文件被外部改动过时自动备份（.bak-*）"],
      note: p.changes.join("\n"),
    });
    if (!ok) return false;
    log(await flows.applyRefreshPlans([p]));
    notify(`已更新 ${label} 的模型列表`, "info");
    void detectAgentConfigOne(agent);
    return true;
  };

  /** 单 agent 刷新处理器:拉模型 → 计划 → 确认 → 执行。 */
  const refreshOne =
    (
      agent: string,
      label: string,
      plan: (cfg: bridge.AppConfig, ids: string[]) => Promise<flows.ModelsRefreshPlan>,
    ): (() => void) =>
    () =>
      void run(`${label} 刷新模型`, async () => {
        readFields();
        if (!validateProvider()) return;
        const ids = await ensureModels();
        if (!ids) return;
        await applyOnePlan(agent, label, await plan(config, ids));
      });

  // Codex 刷新模型:可见模型超上限时先让用户挑选(未接入则直接跳过,不弹选择框)
  $("btn-codex-refresh").addEventListener("click", () =>
    void run("Codex 刷新模型", async () => {
      readFields();
      if (!validateProvider()) return;
      const ids = await ensureModels();
      if (!ids) return;
      const base = await flows.planRefreshCodex(config, ids, undefined, codexMemory());
      if (base.skip) {
        notify(`Codex: ${base.skip}`, "info");
        return;
      }
      const listed = await resolveCodexListed(ids);
      if (!listed) return;
      rememberCodexChoice(listed, ids);
      // 无变化时不落盘(避免每次点击都改写 config.json)
      if (await applyOnePlan("codex", "Codex", await flows.planRefreshCodex(config, ids, listed))) {
        await persistConfig().catch(() => {});
      }
    }),
  );
  $("btn-dsh-refresh").addEventListener("click", refreshOne("dsh", "dsh", flows.planRefreshDsh));
  $("btn-omp-refresh").addEventListener("click", refreshOne("omp", "omp", flows.planRefreshOmp));
  $("btn-reasonix-refresh").addEventListener("click", refreshOne("reasonix", "Reasonix", flows.planRefreshReasonix));
  $("btn-opencode-refresh").addEventListener("click", refreshOne("opencode", "OpenCode", flows.planRefreshOpenCode));
  $("btn-grok-refresh").addEventListener("click", refreshOne("grok", "Grok", flows.planRefreshGrok));
  $("btn-workbuddy-refresh").addEventListener("click", refreshOne("workbuddy", "WorkBuddy", (cfg, ids) => flows.planRefreshBuddy("workbuddy", cfg, ids)));
  $("btn-codebuddy-refresh").addEventListener("click", refreshOne("codebuddy", "CodeBuddy", (cfg, ids) => flows.planRefreshBuddy("codebuddy", cfg, ids)));
  $("btn-hermes-refresh").addEventListener("click", refreshOne("hermes", "Hermes", flows.planRefreshHermes));

  // 全局:刷新全部已接入 agent 的模型列表(单点失败不中断)
  $("btn-agent-inventory").addEventListener("click", () => openInventoryModal());

  $("btn-refresh-all-models").addEventListener("click", () =>
    void run("刷新全部模型列表", async () => {
      readFields();
      if (!validateProvider()) return;
      const ids = await ensureModels();
      if (!ids) return;
      const basePlans = await flows.planRefreshAll(config, ids, undefined, codexMemory());
      // Codex 可见模型超上限:先让用户在上限内挑选(取消则整个批量刷新中止)
      let codexListed: string[] | undefined;
      const codexBase = basePlans.find((p) => p.agent === "Codex");
      if (codexBase && !codexBase.skip) {
        const sel = await resolveCodexListed(ids);
        if (!sel) return;
        codexListed = sel;
        rememberCodexChoice(sel, ids);
      }
      const plans = codexListed ? await flows.planRefreshAll(config, ids, codexListed) : basePlans;
      const ready = plans.filter((p) => !p.skip && p.changes.length > 0);
      if (ready.length === 0) {
        log(plans.map((p) => `- ${p.agent}: ${p.skip ?? "无变化"}`));
        notify("全部已接入 Agent 的模型列表都已是最新", "info");
        return;
      }
      const detail = ready.map((p) => `${p.agent}: ${p.changes.join("; ")}`).join("\n");
      const ok = await confirmDialogAsync({
        title: `刷新 ${ready.length} 个已接入 Agent 的模型列表？`,
        bullets: ["只写模型相关配置，不改 base_url / 密钥 / 默认模型", "各自文件被外部改动过时自动备份（.bak-*）"],
        note: detail,
      });
      if (!ok) return;
      log(await flows.applyRefreshPlans(plans));
      notify(`已更新 ${ready.length} 个 Agent 的模型列表`, "info");
      await persistConfig().catch(() => {});
      for (const a of ["codex", "dsh", "omp", "reasonix", "opencode", "grok", "workbuddy", "codebuddy", "hermes"]) void detectAgentConfigOne(a);
    }),
  );
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

/** 开机自启初始化:查询系统侧真实状态回填 header 开关。自启由 OS 持有(LaunchAgent/注册表),不入 AppConfig。 */
async function initAutostart(): Promise<void> {
  const box = $("chk-autostart") as HTMLInputElement;
  try {
    box.checked = await autostartIsEnabled();
  } catch {
    // 查询失败(如平台不支持):保持关闭,切换时会再次报错
  }
}

let dialogReturnFocus: HTMLElement | null = null;
let dialogSeq = 0;

function topOverlay(): HTMLElement | null {
  const all = document.querySelectorAll<HTMLElement>(".modal-overlay");
  return all.length ? all[all.length - 1] : null;
}

/** 动态插入的弹窗补齐 dialog 语义、初始焦点;全部关闭后把焦点还给触发元素。 */
function syncDialogs(): void {
  const top = topOverlay();
  if (!top) {
    if (dialogReturnFocus && document.contains(dialogReturnFocus)) dialogReturnFocus.focus();
    dialogReturnFocus = null;
    return;
  }
  if (top.dataset.dialogReady === "1") return;
  top.dataset.dialogReady = "1";
  const modal = top.querySelector<HTMLElement>(".modal");
  if (!modal) return;
  if (!dialogReturnFocus) dialogReturnFocus = document.activeElement as HTMLElement | null;
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  const title = modal.querySelector<HTMLElement>("h3");
  if (title) {
    if (!title.id) title.id = `dialog-title-${++dialogSeq}`;
    modal.setAttribute("aria-labelledby", title.id);
  } else {
    modal.setAttribute("aria-label", "对话框");
  }
  modal.setAttribute("tabindex", "-1");
  const target = modal.querySelector<HTMLElement>("input:not([type=checkbox]):not([type=radio]), textarea, [data-autofocus]") ?? modal;
  requestAnimationFrame(() => target.focus());
}

/** Tab 焦点循环限制在最上层弹窗内。 */
function trapDialogFocus(ev: KeyboardEvent): void {
  if (ev.key !== "Tab") return;
  const top = topOverlay();
  if (!top) return;
  const items = [...top.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0);
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!top.contains(active)) { ev.preventDefault(); first.focus(); return; }
  if (ev.shiftKey && active === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && active === last) { ev.preventDefault(); first.focus(); }
}

async function boot(): Promise<void> {
  // 全局兜底:任何未捕获的异步错误都在输出面板可见
  window.addEventListener("unhandledrejection", (ev) => {
    notify(`未处理的错误: ${ev.reason}`, "error");
  });
  // 关闭 webview 右键默认菜单(Reload/返回等)
  document.addEventListener("contextmenu", (e) => e.preventDefault());
  // ESC 只关闭最上层弹窗(确认/编辑弹窗叠加在还原弹窗上时逐层退出);
  // Promise 弹窗(确认/模型选择)走各自的关闭回调,保证 await 能结算
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeToolMenus();
      const overlays = document.querySelectorAll(".modal-overlay");
      const top = overlays[overlays.length - 1] as El | undefined;
      if (!top) return;
      const dismiss = overlayDismissers.get(top);
      if (dismiss) dismiss();
      else top.remove();
    }
  });
  // 全局 JS 错误显示为 toast(暴露隐藏错误)
  window.addEventListener("error", (ev) => notify(`页面错误: ${ev.message}`, "error"));
  // 弹窗打开时锁定主页面滚动(body.modal-open → overflow:hidden)
  const syncModalLock = (): void => {
    document.body.classList.toggle("modal-open", document.querySelectorAll(".modal-overlay").length > 0);
  };
  new MutationObserver(() => {
    syncModalLock();
    syncDialogs();
  }).observe(document.body, { childList: true });
  document.addEventListener("keydown", trapDialogFocus);
  build();
  bind();
  initMcpCard(); // MCP 工具:绑定动作 + 进入视口时自动检测安装状态
  syncCardLock(); // 初始锁定模型列表/工具接入(避免加载配置前可交互)
  initAutostart(); // 开机自启开关:回填系统侧真实状态
  // 日志视图切换(普通 / 原始,选择落到配置里)
  $("log-view").querySelectorAll<HTMLElement>(".log-view-btn").forEach((b) => {
    b.addEventListener("click", () => void setLogView(b.dataset.view === "raw" ? "raw" : "normal"));
  });
  // 升级/安装日志流:逐行写入底部日志面板
  void bridge.onAgentUpdateLog((line) => log([line], "info"));
  // 启动后异步检测各 agent CLI 安装情况(徽标)
  void detectAgents();
  // 启动后异步检查各 agent 可升级状态(橙色↑图标)
  void checkAgentUpdates();
  // 版本号跟随应用版本(发版时由 CI 写入 tauri.conf.json,显示即 tag 版本)
  try {
    const vEl = document.getElementById("app-version");
    if (vEl) vEl.textContent = `v${await bridge.appVersion()}`;
  } catch {
    // 忽略:版本获取失败时保留占位
  }
  // 检查 App 自身更新(有新版才显示提示)
  void checkAppUpdate(true);
  // 窗口从托盘/后台恢复可见或获得焦点时重查(30 分钟节流):长驻实例(关窗仅隐藏、
  // 自启 --background)不重启也能拿到最新版本状态
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void checkAppUpdate();
  });
  window.addEventListener("focus", () => void checkAppUpdate());
  try {
    config = await bridge.loadAppConfig();
    fillForm(config);
    renderGatewayChip();
  } catch {
    // 使用默认配置
  }
  applyModelsPaneWidth(config.modelsPaneWidth ?? MODELS_PANE_DEFAULT);
  // 恢复上次选择的日志视图(默认「普通」),并把 home 路径缩成 ~
  void bridge.homeDir().then((h) => { logHome = h; renderLogAll(); }).catch(() => renderLogAll());
  void syncDebugOnBoot();
  // 代理自愈:开关打开时,若上次拉起的代理进程已退出(重启机器/异常退出),
  // 启动本 app 即自动按当前网关配置重新拉起。Codex 官方模式由 ensureCodexProxy 内部跳过。
  void ensureCodexProxy();
  void flows.ensureClaudeProxy(config).catch((e) => console.warn("[claude-proxy]", e));
  syncProxyEndpointHint();
  // 上次保存的模型列表先恢复(升级/刷新后不丢),随后再自动拉取刷新
  if (config.models && config.models.length > 0) {
    setModelRows(config.models);
  }
  // 首次打开:有上次保存的 Base URL 与 API Key 时自动拉取模型列表
  // (只此一处;此前另有 refreshModelsForActive() 也会拉一次,导致启动时重复请求、日志重复)
  if (config.baseUrl && config.apiKey) {
    void run("自动拉取模型", async () => {
      await refreshModelsForActive();
    });
  }
  // 首次使用或连接不完整:自动打开连接管理,主界面不摆表单
  if (!config.baseUrl || !config.apiKey) openProfileModal();
  // 启动后异步检测各 agent 的配置一致性(方形徽标)
  void detectAgentConfigs();
  // 连接就绪后补一次 MCP 状态(首次 init 时 config 还没加载完)
  for (const kind of ["search", "image"] as const) {
    MCP_ROWS[kind].checkedAt = Date.now();
    void detectMcpAll(kind);
  }
  syncOnboarding();
}

void boot();
