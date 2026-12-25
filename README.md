<p align="center">
  <img src="app-icon.png" width="112" height="112" alt="Axon LLM dispenser">
</p>

<h1 align="center">Axon LLM dispenser</h1>

<p align="center">把<strong>你自己的 OpenAI 兼容网关</strong>一键写进 11 个 Agent 工具的官方配置</p>

<p align="center">
  <a href="https://github.com/dncore/axon-llm-dispenser/releases"><img src="https://img.shields.io/github/v/release/dncore/axon-llm-dispenser" alt="release"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-blue" alt="platform">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
</p>

---

填入 `base_url` + `api_key`，Axon 把它们写进 Codex、Claude Code、dsh、Pi、omp、OpenCode、Grok、WorkBuddy、CodeBuddy、Hermes、Reasonix 各自的**官方配置文件**，并在协议对不上时用本地转换代理补齐差异。

**它不接管你的推理流量**——除两个明确标注、可随时关掉的本地代理外，请求仍然直连你的网关。

> **关于命名**：Axon（轴突）是神经元向外传递信号的突起。本项目把鉴权配置分发给各个 Agent，行为类似，故名。

## 目录

- [安装](#安装) · [快速开始](#快速开始) · [支持的工具](#支持的工具)
- [功能](#功能)：[连接管理](#连接管理) / [模型列表](#模型列表) / [接入详情与配置编辑器](#接入详情与配置编辑器) / [写入策略](#写入策略) / [备份与还原](#备份与还原) / [安装与升级](#安装与升级) / [MCP 联网搜索](#mcp-联网搜索) / [MCP 文生图](#mcp-文生图) / [运行日志](#运行日志) / [调试接口](#调试接口)
- [网关兼容](#网关兼容) · [截图](#截图) · [从源码构建](#从源码构建) · [技术栈](#技术栈)

## 安装

**Homebrew（macOS，推荐）**

```bash
brew tap dncore/axon-llm-dispenser
brew trust dncore/axon-llm-dispenser   # 授权 tap 执行安装脚本
brew install --cask axon-llm-dispenser
```

**手动下载**：从 [Releases](../../releases) 取对应平台便携包，解压即用。

| 平台 | 产物 |
|------|------|
| macOS | `axon-llm-dispenser-macos-<版本>.zip`（`.app`，ad-hoc 签名） |
| Windows | `axon-llm-dispenser-windows-<版本>.zip`（便携 exe） |

> macOS 首次打开若被拦截：右键 →「打开」→「打开」，或 `xattr -dr com.apple.quarantine /Applications/Axon.app`。

## 快速开始

1. 首次启动自动弹出「连接管理」，填 Provider 名、Base URL、API Key。显示名、Anthropic 端点、ChatGPT 兼容端点都可留空（点击折叠项按需展开）。之后点 header 左上角的连接按钮随时打开。
2. 点「保存」：会先拉取模型列表验证连接，成功后设为当前连接并初始化主界面（模型列表与工具接入）。
3. 在「工具接入」点目标 Agent 的「**配置**」并确认——写入它的官方配置文件。只想更新模型列表时用「同步」。
4. 换网关：header → 连接管理 → 切换或新建 → 「保存」→ 逐个 Agent 点「配置」。

> 网关连接成功前，「模型列表」与「工具接入」两张卡片置灰锁定；未配置时顶部有可关闭的引导条。

## 支持的工具

| 工具 | 写入位置 | 备注 |
|---|---|---|
| **Codex** | `~/.codex/config.toml` + `models.json` | responses 协议；可见模型上限 8 个 |
| **Claude Code** | `~/.claude/settings.json` 的 `env` 块 | 角色模型映射弹窗；只接受严格 JSON |
| **Reasonix** | `~/.reasonix/config.toml` + `.env` | 可生成 / 关闭固定鉴权 Token |
| **DeepSeek Harness (dsh)** | `~/.dsh/settings.yaml` + `.credentials.yaml` | 新版 `cordis.patch.yml` 仅只读识别 |
| **Pi agent** | `~/.pi/agent/models.json` + `settings.json` | 兼容 `pi-agent-dispenser` 写的配置 |
| **Oh My Pi (omp)** | `~/.omp/agent/models.yml` + `config.yml` | |
| **OpenCode** | `~/.config/opencode/opencode.json` + `auth.json` | 密钥 0600，官方 `auth login` 同款格式 |
| **Grok** | `~/.grok/config.toml` | 官方 grok 模型保留走官方通道 |
| **WorkBuddy** | `~/.workbuddy/models.json` | 桌面应用，无 CLI |
| **CodeBuddy** | `~/.codebuddy/models.json` | 桌面应用，无 CLI；项目级配置优先 |
| **Hermes** | `~/.hermes/config.yaml` | `auxiliary.*` 与 `fallback_providers` 不动 |

## 功能

### 连接管理

- **多套连接（profile）**：彼此平级，没有预置模式。每套含 Provider 名、显示名、Base URL、API Key、Anthropic 端点、ChatGPT 兼容端点、模型列表；`当前` 标记的那套供所有 Agent 使用。
- **显示名默认留空**：留空时 placeholder 自动继承 Provider 名，header 与各工具也回落到 Provider 名。
- **Anthropic / ChatGPT 兼容端点默认折叠**：已填写时折叠标题旁显示绿点，点击展开编辑。Anthropic 端点留空按 Base URL 自动推导；ChatGPT 兼容端点留空则与 Base URL 一致，且只用于 Codex 的 `base_url`。
- **两种提交按钮**：「保存」= 校验 → 去重合并 → 设为当前 → 拉取模型验证连接 → 落盘（连接验证失败会退回原当前连接并提示，新配置保留在列表里可改后再保存）；「设为当前」= 只切换为当前连接、不重新拉取模型。关闭弹窗会放弃未保存的编辑（不再静默落盘未验证的配置）。
- **重复配置提示合并**：同一个 Base URL + 同一个 API Key 视为同一条连接（Provider 名 / 显示名不同也算重复，忽略末尾斜杠与主机大小写）；保存时命中已有配置会弹窗确认，确认后合并为一条（保留已有配置的 id / 名称并补全它缺少的端点）。
- **读取已安装 Agent 配置**：弹窗底部的「读取已安装 Agent 配置」会扫描本机已安装 Agent 的 custom provider，列出候选并二次确认后保存为连接配置（保存前会去重；本机 Axon 转换代理地址会自动跳过）。支持端点反推：Claude 的 Anthropic 端点反推 Base URL，Codex / 其它 Agent 的 Base URL 反推 Anthropic 端点，Codex 的 `base_url` 同时记作 ChatGPT 兼容端点。
- **必填校验**：Provider 名、Base URL（须 `http(s)://`）、API Key 缺项标红；至少保留一套连接。
- **Codex 账号模式二选一，一键切换并应用**：点「自建网关 / 官方账号」后弹窗只说明关键事实（官方登录是否保留、自建模型列表是否保留），确认后直接写入配置，不再需要再点「配置」。切到官方账号时保留 `auth.json` 与 `models.json`，不会退出官方登录，也不会删除自建模型目录。
- **重启提示**：切换/更新配置后检测正在运行的 ChatGPT / Codex 桌面客户端，可一键重启（关闭后重新打开）；选择稍后则在 Codex 行留下「待重启」角标，点击可再次弹出重启弹窗。
- **配置 Codex 时选择端点**：弹窗可选「ChatGPT 兼容端点」或「Base URL」；兼容端点有值时默认选它，未填写则自动使用 Base URL。选 ChatGPT 兼容端点时 Codex 直连该端点（不走本机转换代理）；选 Base URL 时沿用当前代理开关。
- **两个本地转换代理**，开关在各自 Agent 行内：
  - **Codex 代理**（默认开，`localhost:17321`）——Responses→Chat，解决网关 `/responses` 不执行工具调用。
  - **Claude 代理**（默认关，`localhost:17322`）——Anthropic Messages→Chat；网关没有 `/api/anthropic` 时用。
- 切换连接或保存后代理按新上游自动重启；各 Agent 需重新点「配置」才会用上新连接。
- 用过的 Provider 名记进 `knownProviders`，改名后旧产物仍能被认出并清理。
- **历史配置自动迁移**：早期单套配置自动变成一条 profile；旧的多 Provider 配置逐条保留，不再收敛。

### 模型列表

- 拉取 `/models`，左侧列表**始终展示网关全量模型**（过滤 Doubao 后）。
- **勾选要用的模型**：每行一个勾选框（取代删除按钮）——只有勾选的模型会写入各 Agent 配置；顶部有「全选 / 全不选」与已选计数。勾选会持久化：重新拉取时新出现的模型自动勾选、列表里消失的模型自动从勾选里清理。
- **行内元数据（定宽三列，类表格对齐）**：模型 id（永远完整显示、不截断）+ 上下文/最大输出（列宽 64，如 `1M/384K`）+ 输入/输出单价（列宽 88：登录过「AI 应用门户」时显示门户的 `¥` 单价，否则退回模型表里的官方参考价 `$`；无价格显示 `—`）+ 供应商 `owned_by`（列宽 84，始终保留该列；缺省 `—`）。行高 34px。一行放不下不换行、自动折叠（先隐藏供应商 → 再隐藏单价 → 最后隐藏上下文）；悬浮行尾「⋯」看完整规格（含缓存单价与能力）。
- **门户单价（可选）**：配置了门户地址且已通过「飞书扫码获取 Key」登录过时，启动/拉取模型后会带保存的会话向门户读取模型价格（输入/输出 每 1M tokens，24h 本地缓存）；未登录或门户不可达时静默退回官方参考价。
- **宽度可拖动**：拖动两列之间的边界调整模型列表宽度（540–680px，最小 = 默认 540px，聚焦后方向键 ±16px），宽度持久记忆；旧版本存下的更窄宽度会在启动时自动放宽到 540。
- **搜索框**：按模型 id / `owned_by` 即时过滤；计数变成「匹配 / 总数 个模型」。
- **过滤 Doubao 系模型**（默认开），拉取与生成配置均不含。
- 滚动条统一为细样式并始终显示；每个 Agent 的已配置模型与配置状态在它的「详情」弹窗里看（见下）。

### 接入详情与配置编辑器

- **全局操作在标题行**：工具接入卡片右上角与左侧模型列表的「重新拉取」同款位置放「接入详情 / 同步模型 / 升级」+「?」帮助；卡片里第一行是**表头**（Agent / 接入状态 / 操作 / 角标 / 账号模式 / 代理，与数据行同一套 7 列网格、滚动时吸顶）。
- **接入详情**（工具接入标题行）：一次列出 11 个 Agent 的实际/期望 baseUrl、当前启用的 provider、本 app 名称，以及所有同凭据（baseUrl + Key 相同）的重复 provider。可勾选清理非当前、非本 app 名称的重复项（清理前备份；Grok 还会保护被 `[model.*]` 引用的 provider）；对 Codex / Reasonix / dsh / Pi / OpenCode / Hermes 可一键把本 app 名称设为当前 provider。
- **「详情」弹窗**（点行尾「⋯」→「详情」）：把原来左侧面板里的配置状态与已配置模型收进一个弹窗——先给结论（已接入 / 待更新 / 未接入 / 官方账号）+ 实际/期望端点 + 鉴权是否一致，详细状态与原始输出折叠可展开；下方是已配置模型（增删改先落草稿，保存时二次确认才写盘；只走「仅更新模型列表」逻辑，不动 base_url / 密钥 / 默认模型）。Claude（角色映射）与 cordis 形态的 dsh 为只读。弹窗底部可直接跳到「编辑配置文件」。
- **「编辑配置文件」**：打开该 Agent 配置文件的编辑器，多文件用页签切换，带行号与滚动同步；保存前按格式校验（JSON / JSONC / TOML / YAML / ENV），不合法时给出行列号与原始错误且不写盘。
- **「状态小标签」**：每行名称后跟一个小标签——绿「已接入」= 与当前网关一致、橙「待更新」= 配置与当前连接不一致、灰「未接入」= 尚未写入、蓝「官方账号」= Codex 官方模式；不用点开详情就能一眼看出哪行需要配置。
- **行内只留一个主按钮**：每行只放「配置」（待更新时高亮）；详情、同步模型列表、选择可见模型、编辑配置文件、从备份还原等全部收进行尾的「⋯」菜单。每行是 7 列定宽网格：图标 / Agent / 接入状态 / 操作（配置 · ⋯）/ 角标（Pi 扩展、Codex 待重启）/ 账号模式（自建网关↔官方账号）/ 代理开关——**接入状态紧贴「配置」左侧**，特殊列（角标 / 账号模式 / 代理）统一排在最右，右侧 5 列一律右对齐、各自独立一列，缺失项留空白占位；列名在上方表头里。
- **右侧 Agent 行本身不响应点击**（只做展示；所有操作在行内按钮 / 「⋯」菜单里）。

### 写入策略

- 所有写入都是**合并式补丁**：只 upsert 本工具管理的键，你自己加的键、注释、per-model 自定义字段原样保留。
- **模型条目按 id 合并**：网关下架且确属本工具写入的条目随同步移除，其它条目一律不动。
- **残留清理三条件同时满足才执行**：① 署名属本 app 家族 ② provider 名既非当前值也不在 `knownProviders` 里 ③ 模型已不在网关列表。用户手写、无本 app 署名的内容一概不动。
- **同步 = 只写模型派生部分**：`base_url` / API Key / 默认模型 / provider 元数据都不动；内容无变化时不写盘、不产生备份。
- **Codex 可见模型上限 8**（超过会让 Codex 客户端模型列表渲染错乱）：超限时弹选择框，未选中的写 `visibility="hide"`——不出现在选择器，但仍可作默认模型或 `codex -m <id>` 指定。
- **DeepSeek 官方特配**：pi 与 omp 的 DeepSeek 模型按官方接入指南写入 thinking 等级锁定（`minLevel: high / maxLevel: xhigh`）+ 完整 compat 块——缺省时思考模式下的工具调用会 400。

### 备份与还原

- **按需备份**：只有检测到外部改动才备份为 `.bak-<时间戳>`；文件当前内容就是本 app 上次写入时不重复备份。还原前会另存 `.bak-pre-restore-*`。
- 还原弹窗每条备份支持应用 / 改名 / 删除（破坏性操作二次确认）。
- **清理自动备份**：每个文件保留最近 10 个；手动重命名的（如 `.bak-mcp-disable`）不受影响。
- 备份可查看与编辑，保存前按扩展名校验 JSON / TOML / YAML。

### 安装与升级

- **Agent 图标**：每个 Agent 行显示各自的品牌图标（Claude Code / Codex / DeepSeek Harness / Pi / Oh My Pi / Reasonix / OpenCode / Grok / WorkBuddy / CodeBuddy / Hermes）。
- **安装检测**：图标右下角小角标 = CLI 检测结果：绿点 = 检测到 CLI，灰色空心 = 未检测到（未检测到的 Agent 图标整体置灰；检测覆盖 PATH 与各官方安装方式的常见目录，兼容 macOS / Windows / Linux）。
- **Agent 排序**：工具接入列表按 Agent 名称字母序排列。
- **升级**：角标变橙色 ↑ 表示有新版本，点击按现有安装方式升级（npm 全局 / pnpm / bun / Homebrew / 官方自更新 / npx 缓存刷新）。标题行「升级」可批量处理。
- **未安装的 Agent**：点图标一键安装，多方式时弹窗选择。OpenCode 有 npm 时只给 `npm install -g opencode-ai`，无 npm 才提供 brew / winget 备用。
- **Pi 扩展**：橙色 `ext` 角标 = 更新 extensions，可单独点；升级 pi 本体时成功后会自动顺带更新。
- 升级/安装过程逐行实时输出到运行日志（右上角「设置 → 运行日志」查看）。

### MCP 联网搜索

把网关的 `/api/v1/tools/search` 与 `/tools/fetch` 以 MCP 工具（`web_search` / `web_fetch`）接回各 Agent。**调用工具接口不占用模型额度**，走本网关的 Claude Code 也能用上搜索（Anthropic 服务端 WebSearch 会被网关 422）。

- **内置服务，无需 Node.js**：`web_search` / `web_fetch` 实现在 Axon 可执行文件里（`--mcp-search` 子命令），写进配置的 `command` 指向 app 自身路径，不依赖 npm / npx，也没有 npx 首次下载的冷启动超时。移动 app 位置后需重新点「写入」。
- **凭据复用当前连接**：`DEEPSEEK_API_KEY` 取当前 API Key，两个 `*_BASE_URL` 取当前 Base URL 后接 `/tools`。写入前会 `POST {base}/search` 探测，200 / 401 / 402 / 404 分别对应可用 / Key 无效 / 额度不足 / 换下一个候选端点。
- 支持 10 个客户端（Reasonix 除外），只增删改 `deepseek-search` 这一条，其它 MCP server 原样保留。
- 常见坑：Claude Code 读的是 `~/.claude.json` 而不是 `settings.json`；CodeBuddy 的文件名带点（`.mcp.json`）；WorkBuddy 的文件**不能有 BOM**，且新条目要在界面里批准一次才会连。

### MCP 文生图

把网关的 OpenAI 兼容 `POST /api/v1/images/generations` 以 MCP 工具（`generate_image`）接回各 Agent——给自定义 provider 加上生图能力。与联网搜索并列（卡片里的第二行），互不影响。

- **内置服务，无需 Node.js**：`generate_image` 实现在 Axon 可执行文件里（`--mcp-image` 子命令），写进配置的 `command` 指向 app 自身路径；server 名 `axon-image`。移动 app 位置后需重新点「写入」。
- **凭据复用当前连接**：`AXON_IMAGE_API_KEY` 取当前 API Key，`AXON_IMAGE_API_BASE_URL` 取当前 Base URL（服务实际调用 `{base}/images/generations`）。写入前 `GET {base}/images/generations` 探测路由（405 = 路由存在，生成走 POST）。
- **参数**：`prompt`（必填）、`size`（`auto` / `1024x1024` / `1536x1024` / `1024x1536` / `2048x2048` / `2048x1152` / `3840x2160` / `2160x3840`，或自定义 `WIDTHxHEIGHT`）、`quality`（`auto` / `low` / `medium` / `high`）、`output_path`、`model`（默认 `openai/gpt-image-2`）。
- **输出**：图片（`data[].b64_json`）保存到本机并返回绝对路径；默认目录 `~/Pictures/axon-images`（可用 `AXON_IMAGE_OUTPUT_DIR` 覆盖），调用时传 `output_path` 可指定文件或目录。
- 支持 10 个客户端（Reasonix 除外），只增删改 `axon-image` 这一条；Codex / Grok 会写入 `tool_timeout_sec = 300`（生成常需几十秒，默认 60 秒可能被截断）。

### 运行日志

- 日志不再常驻主界面：右上角设置（齿轮）菜单 →「**运行日志**」打开弹窗查看（关闭后节点移回后台，日志保留）。
- 关键结果走 **toast / 确认弹窗**（写入成功、失败、同步结果等），弹窗里可看完整过程与细节。
- **双视图**（选择长期生效）：
  - **普通**——把日志翻译成人话：`No such file` → 「文件不存在（该工具可能还没安装）」、`HTTP 401` → 「密钥无效或已过期」、npm `notice/warn` 噪音省掉，路径里 `$HOME` 缩成 `~`。
  - **原始**——终端风格完整原文，排错与提 issue 用。
- 翻译规则表在 `src/core/log-text.ts`，一条规则 = id + 正则 + 输出 + 自测样例；**未命中的行原样保留**，宁可露原文也不猜错。

### 调试接口

header 右上角设置（齿轮）菜单里的「调试接口」开关（默认关）在 `127.0.0.1:17324` 起本地接口，供脚本或 MCP 读取 app 状态：

| 接口 | 说明 |
|---|---|
| `GET /health` | 版本、端口、可用动作 |
| `GET /config[?reveal=1]` | 当前 `config.json`，默认把凭据替换为掩码 |
| `GET /logs?limit=200` | 界面日志最近 N 行 |
| `GET /agents` | 各 Agent 配置检测快照 |
| `POST /action` + `GET /action/:id` | 白名单动作：`snapshot_agents` / `detect_agent` / `refresh_models` / `get_state` / `ping` |

配套 MCP 服务器（无额外依赖，Node 18+）：

```bash
node scripts/axon-mcp.mjs --print-config
```

把输出贴进任意 MCP 客户端即可使用 `axon_health`、`axon_config`、`axon_logs`、`axon_agents`、`axon_action`。接口只监听回环地址，关闭开关即停止。

## 网关兼容

canonical 模型表只记模型官方规格；某些网关/渠道的实测行为与规格不符，修正在 `GATEWAY_OVERLAYS`（配置侧）和 `gpt6_caps()`（代理侧）两处本地层处理，不入 canonical、不受 `sync:models` 覆盖。

已覆盖：`/responses` 不执行工具调用、`gpt-6-sol` 族拒收 `none` 档且带工具时拒收采样参数、`gpt-6` 族只认 `max_completion_tokens`、流式请求挂起、渠道轮换导致的随机 400，以及坏历史快照的容错（空/缺失的 `function_call.arguments` 归一 `"{}"`、被打断的 tool-call 块重排、带内 422 的首帧状态码与详细错误回放）。上游确定不修时，代理会自己在 system 提示词里补齐工具定义并解析回 `tool_calls`。

各客户端的实测可用性与残余限制见 **[docs/GATEWAY-COMPAT.md](docs/GATEWAY-COMPAT.md)**。

## 截图

> 以下为**脱敏 mock 数据**渲染，不含任何真实凭据。

| 主界面 | Claude 模型映射 |
|---|---|
| ![主界面](docs/screenshots/main.png) | ![Claude 模型映射](docs/screenshots/claude-mapping.png) |

| 配置确认 | 备份还原 |
|---|---|
| ![配置确认](docs/screenshots/confirm.png) | ![备份还原](docs/screenshots/restore.png) |

| 配置编辑器（行号 + 格式校验） | MCP 工具 |
|---|---|
| ![配置编辑器](docs/screenshots/cfg-editor.png) | ![MCP 工具](docs/screenshots/mcp.png) |

## 从源码构建

```bash
# 前置：Node 20+、Rust、macOS 需 Xcode
npm install
npx tauri dev      # 开发运行
npx tauri build    # 产物 .app（macOS）/ 便携 zip（Windows，经 CI）
```

测试：

```bash
npx vitest run                    # 前端纯函数
cd src-tauri && cargo test        # Rust：配置校验 / 升级分类 / CLI 检测
npm run smoke:ui                  # UI 冒烟（无头 Chrome + mock Tauri IPC）
```

`smoke:ui` 会打开真实构建产物、mock 掉 Tauri IPC 换成内存文件系统，跑布局、Codex 可见模型上限、配置写入与备份策略三组断言。需要系统 Chrome/Chromium，或用 `CHROME_BIN=` 指定。

## 技术栈

- **Tauri v2** + TypeScript (Vite)，vanilla UI，适配 macOS / Windows
- 核心配置逻辑为**纯函数**（`src/core/`）：各 Agent 的配置补丁、模型元数据推断、配置一致性检测，`vitest` 覆盖
- Agent 升级/安装逻辑移植自 [agent-update-way](https://github.com/dncore/agent-update-way)，`cargo test` 覆盖

## License

[MIT](LICENSE)
