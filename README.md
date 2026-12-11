<p align="center">
  <img src="app-icon.png" width="112" height="112" alt="Axon LLM dispenser">
</p>

<h1 align="center">Axon LLM dispenser</h1>

<p align="center">把<strong>你自有的 OpenAI 兼容网关</strong>(任意 <code>base_url</code> + <code>api_key</code>)一键配置到各 Agent 工具(Codex、Claude Code、dsh、Pi、omp、Reasonix、Grok、WorkBuddy、CodeBuddy、Hermes 等,持续扩展),<br>并把网关的<strong>网页搜索 / 网页抓取</strong>以 MCP 工具接回各 Agent</p>

<p align="center"><em>关于命名：<strong>Axon（轴突）</strong>是神经元的一部分，由神经细胞的细胞本体向外延伸突起，是神经系统中主要的神经信号传递渠道。本项目作为 provider 鉴权分配器，行为非常接近轴突的生物学意义，因此命名 Axon。</em></p>

<p align="center"><em>About the name: <strong>Axon</strong> is part of a neuron — a projection extending outward from the cell body, serving as the primary channel for signal transmission in the nervous system. As a provider-credential dispenser, this project behaves much like an axon in its biological sense, hence the name Axon.</em></p>

<p align="center">
  <a href="https://github.com/dncore/axon-llm-dispenser/releases"><img src="https://img.shields.io/github/v/release/dncore/axon-llm-dispenser" alt="release"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-blue" alt="platform">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
</p>

---

## 功能

### 连接管理（多套网关 + Codex 账号模式）

主界面**不再常驻连接表单**：header 左侧只保留一个红绿灯 + **当前配置名**（地址与 Key 情况在悬停提示里），点它打开「连接管理」弹层。首次启动或连接不完整时自动打开；拉取模型遇到 401/403 也会自动弹出。

- **多套连接（profile）**：每套由你创建、彼此平级，没有预置模式；含 Provider 名 / **配置名（即显示名，header 与各工具都用它；可留空，留空则用 Provider 名）** / Base URL / API Key / Anthropic 端点 / 模型列表；列表里点一条展开详情维护，`当前` 标记的那套供所有 Agent 使用。新建、保存、设为当前、删除都在弹层里完成
- **必填校验**：保存 / 连接并保存 / 设为当前前会校验 Provider 名、Base URL（须 http(s)://）、API Key，缺项标红并聚焦；配置名可留空；至少保留一套连接，不能删空
- **连接并保存**：拉取 `/models` 成功后才设为当前；**设为当前**：只切换不重拉；**保存**：只落盘不切换；**删除**：删掉这一套（各 Agent 已写入的配置不受影响）
- 切换连接或保存连接后 Codex / Claude 转换代理会按新网关自动重启（`upstream` 变化即重启）；各 Agent 需要重新点「配置 / 同步」才会写入新连接
- 写入按**每个 Agent 卡片上的「配置」按钮**各自进行（Claude 沿用 settings.json 现有角色映射，Codex 自动处理转换代理与可见模型）
- **Codex 行右侧的「官方账号 / 自建网关」二选一**（切换需二次确认）
  - **自建网关**（默认）：config.toml 写 `model_provider` / 顶层 `model` / `model_catalog_json`，经本机转换代理指向你填的网关
  - **官方账号**：撤掉上面三样（`model_provider` 置 `openai`），Codex 走 ChatGPT 登录 + 自带模型目录；`[model_providers.*]` 段保留，随时切回。该模式下行内「代理」开关隐藏、转换代理进程停止
- **行内「代理」开关**（Codex / Claude 各一个，不再放 header）；**开关与 Agent 写入的端点强绑定**：切换开关会立即改写已写入的端点（Codex 只改本 app provider 段的 `base_url`，Claude 改写 `ANTHROPIC_BASE_URL`），未写入过则等点「配置」时按当前开关写入；连接表单在代理开启时显示「写入 Agent 的端点」提示，网关 Base URL 始终是代理上游、不会被开关改写
  - **Codex 代理**（默认开，`localhost:17321`）：Responses→Chat 转换，解决网关 `/responses` 不执行工具调用的问题
  - **Claude 代理**（默认关，`localhost:17322`）：Anthropic Messages→Chat 转换；网关没有 `/api/anthropic` 或需要用网关模型跑 Claude Code 时打开。模型映射沿用「Claude 配置」弹窗里的角色映射：代理会去掉 `[1m]/[200k]` 后缀，并把 `claude-*-opus/sonnet/haiku/fable` 按 `ANTHROPIC_DEFAULT_*_MODEL` 解析成网关模型；已配置过 Claude 时开关会同步改写 `ANTHROPIC_BASE_URL`
- **Provider 名 / 配置名**：写入各工具的路由名与展示名（默认 `axon` / `Axon`；配置名就是显示名）；用过的名字会记进 `knownProviders`（改名后旧产物仍能被认出并清理）
- **Base URL / API Key**：你的 OpenAI 兼容网关地址与凭据；API Key 输入框带 👁 明文/密文切换
- **Anthropic 端点**（Claude 直连用，可留空自动推导 `/api/v1 → /api/anthropic`；开启 Claude 代理时该字段不生效，端点指向本机代理）
- **左侧模型列表跟随右侧 Agent**：点某个 Agent 行，标题变为「模型列表 · Codex」，左列顶部直接显示该 Agent 的**配置状态**（结论 + 实际/期望端点，鉴权只在**不一致**时提示；详细字段折叠在「详细状态」里，可单独刷新），与模型列表之间有分割线；下方列出**已写入的模型**（Claude 标注角色；Codex 只列 `visibility != hide` 的生效模型；其它 Agent 读各自配置文件）；点 app 空白处或「重新拉取」还原全量网关模型
- **在左侧增删改已配置模型**：Agent 视角支持添加（回车/「添加」）、改 id（✎）与删除（×）。「添加模型」工具条固定在模型列表顶部（列表滚动时不移动，状态区单独滚动）。改动先落在草稿（行数实时变化），点「保存」时先算变更并**二次确认**才写盘；删除同样先二次确认且只改草稿。「撤销」放弃未保存的修改。保存走各 Agent 的「仅更新模型列表」逻辑，不改 base_url / 密钥 / 默认模型，外部改动过自动备份 `.bak-*`。Claude（角色映射）与 cordis 形态的 dsh（`cordis.patch.yml`）为只读并说明原因
- **Pi 的接入检测兼容 pi-agent-dispenser**：插件把自定义网关写在 `~/.pi/agent/custom-providers.json`（不在 Pi 的 `models.json`），且 provider 名可能与本 app 不同——检测会按 **baseUrl 是否一致** 认作已接入，名称相同时直接认；状态弹窗会注明「由 pi-agent-dispenser 管理」
- **「状态」改为弹窗**：先给结论（已接入 / 待更新 / 未接入）与实际/期望端点、鉴权是否一致，再把状态字段逐条排版（状态词转彩色标签、去掉开发者措辞），原始输出折叠在底部供排查；不再刷底部终端日志
- **每个 Agent 的「详情」**：打开其配置文件的编辑器（多文件用页签切换），带行号、等宽字体与滚动同步；保存前按格式校验（JSON / JSONC / TOML / YAML / ENV），不合法时输入框标红并给出「第几行第几列 + 原始错误」，不写盘；合法才写，外部改动过自动备份 `.bak-*`。Claude 的 `settings.json` **只接受严格 JSON**（实测 Claude Code 2.1.340：一个尾逗号或注释会让它整份跳过并报 `Invalid or malformed JSON (line N, column M)`）；本 app 读取时容忍 JSONC，但检测到非严格 JSON 会在配置状态里标「注意：Claude Code 会整份跳过」，点「配置」即按严格 JSON 重写
- **工具接入的全局操作**（接入详情 / 同步模型 / 升级）独立成一条工具栏，与 Agent 列表分开，不再像列表表头
- header 红绿灯实时指示连接状态（灰=未测试 / 蓝脉冲=连接中 / 绿=成功 / 红=失败）
- 配置保存后重启自动加载并**自动拉取当前连接的模型列表**（模型列表按 profile 持久化，切换不丢）
- **历史配置自动迁移**：早期单套配置自动变成一条 profile；0.5.2x 的多 Provider 配置逐条保留，不再收敛

### 模型列表（右侧全高卡片）

- 拉取 `/models`，每行展示 **模型 ID + 上游厂商**（`owned_by`，即上游厂商标识）
- **「无思考」标记**：命中「网关兼容层」且该网关下**确实拿不到思考输出**的模型会标红提示，自动挑选默认模型时跳过（显式配置的默认模型不受影响）。2026-10-10 复测后**当前没有模型被标**：`gpt-6-luna` 的 tools×reasoning 互斥已不成立（带工具也能思考），两个 Sol 模型是「关不掉思考」而不是「拿不到思考」
- **过滤 Doubao 系模型**开关（默认开启），拉取与生成配置均不含
- 单行移除、实时数量统计

### 工具接入（11 个 Agent）

| 工具 | 写入位置 |
|------|------|
| **Codex** | `~/.codex/config.toml` + `models.json`（responses 协议） |
| **Reasonix** | `~/.reasonix/config.toml` `[[providers]]` + `.env`，支持生成 / 关闭固定鉴权 Token |
| **DeepSeek Harness** | `~/.dsh/settings.yaml`（`llm-pi-ai.providers` + `agent-default-model`）+ `.credentials.yaml`；新版 dsh 的 `~/.dsh/cordis.patch.yml`（`- id: llm-pi-ai` → `config.providers`）只读识别接入状态与模型，写入仍走官方 settings 形态 |
| **Claude Code** | `~/.claude/settings.json` 的 `env` 块，**角色模型映射弹窗** |
| **Pi agent** | `~/.pi/agent/models.json`（`providers`）+ `settings.json`（defaultProvider/Model） |
| **Oh My Pi (omp)** | `~/.omp/agent/models.yml`（`providers`）+ `config.yml`（`modelRoles.default`） |
| **OpenCode** | `~/.config/opencode/opencode.json`（`provider` 块 + 默认 `model`）+ `~/.local/share/opencode/auth.json`（密钥，0600，官方 `opencode auth login` 同款格式） |
| **Grok** | `~/.grok/config.toml` `[model_providers.<name>]`（api_key 明文、chat_completions）+ 每模型 `[model.<id>]` 块（含点号 ID 引号键，context_window 驱动自动压缩）+ `[models]` default；官方 grok 模型保留走官方通道（混合模式，无需 `grok logout`） |
| **WorkBuddy** | `~/.workbuddy/models.json` 自定义模型条目（顶层裸数组）：`id`/`name`/`vendor`/`apiKey`（明文）/`maxInputTokens`/`maxOutputTokens`/`url`（完整 `/chat/completions`）/`supportsToolCall`/`supportsImages`/`supportsReasoning`，另写客户端支持的 `thinkingLevelMap` + `reasoning{supportedEfforts, canDisableThinking}`（缺这两项客户端会放开所有思考档位，网关侧易 400）；保存后 1 秒内热加载 |
| **CodeBuddy** | `~/.codebuddy/models.json` 对象信封（`models` + `availableModels`），条目 schema 同上；`availableModels` 已存在且非空时自动追加本次模型 id（空/缺省 = 下拉显示全部）；项目级 `<workspace>/.codebuddy/models.json` 优先于用户级 |
| **Hermes** | `~/.hermes/config.yaml` 的 `providers.<name>`（`base_url` + `api_key` 明文 + `transport: chat_completions`（已有 `api_mode` 则沿用）+ 每模型 `context_length`、`supports_vision`）+ `model.provider` / `model.default`；`auxiliary.*` 各槽位与 `fallback_providers` 不动 |

每个 Agent 行内只保留**安装图标**（WorkBuddy / CodeBuddy 是桌面应用、没有 CLI，置灰不参与检测）：

- 📦 **安装检测**：绿=已检测到 CLI，灰=未检测到（PATH + 各官方安装方式的常见目录，兼容 macOS/Windows/Linux）
- **配置状态**不再占用工具列表的一列：选中 Agent 后显示在左侧模型卡片顶部（`已接入` / `待更新` / `未接入` + 实际/期望端点，鉴权只在**不一致**时提示），详细字段折叠在「详细状态」里。「配置」操作成功后自动重检；待更新的行会把「配置」按钮高亮。

每行只显示高频动作（悬停有完整说明，卡片标题行的「?」列出全部）：**配置** + **同步**（仅更新模型列表；Claude / Pi 为**状态**）；**选模**、**状态**、**还原**、**生成鉴权 Token**（Reasonix）、**关闭鉴权**等低频/破坏性动作收进行尾的「⋯」菜单。Codex 的「自建网关 / 官方账号」并入同一行右侧操作区，不再单独占第二行。

标题行另有「**接入详情**」：一次列出 11 个 Agent 的实际/期望 baseUrl、当前启用 provider、本 app 名称，以及所有同凭据（baseUrl+Key 相同）的 provider。可勾选清理非当前、非本 app 名称的重复项（清理前备份；Grok 还会保护被 `[model.*]` 引用的 provider）；对 Codex / Reasonix / dsh / Pi / OpenCode / Hermes 可一键把本 app 名称设为当前 provider，再清理旧名称。

### 同步模型（仅更新模型列表）

除 Claude Code（无模型列表）外的接入工具（Codex / dsh / omp / Reasonix / OpenCode / Grok / WorkBuddy / CodeBuddy / Hermes）各有一个「**同步**」按钮，
标题行还有一个「**同步模型**」= 同步全部模型列表（一次同步所有已接入的 Agent，未接入的自动跳过，单个失败不中断）：

- 只写**模型派生部分**，`base_url` / API Key / 默认模型 / provider 元数据一概不动：
  Codex 只写 `models.json`（不碰 config.toml、不重启转换代理）；dsh / omp 只改 `providers.<name>` 的 `models`；
  Reasonix 只改 `models` + `model_overrides`；OpenCode 只改 `provider.<name>.models`；Grok 只改 `[model.<id>]` 块（default 失效时修正）；
  WorkBuddy / CodeBuddy 只合并模型条目（`url` / `apiKey` 沿用文件现值）；Hermes 只改 `providers.<name>.models`（`model.default` 失效时修正）
- 模型来源 = 右侧**当前模型列表**（Doubao 过滤开关生效）；需要网关最新列表时先点模型卡片标题行的「重新拉取」
- 条目按 id 识别：新增写入、已有条目只更新管理字段、**网关已下架的条目移除**（非本工具写入的条目/模型块原样保留）
- **内容无变化时不写盘、不产生备份**；写入前的确认框会列出具体变更
- **Codex 可见模型上限 8 个**（`visibility="list"`，ChatGPT/Codex 客户端模型列表超过该数量会渲染错乱）：
  超上限时先弹「Codex 可见模型」选择框让用户在上限内挑（预选 = 该 Provider 上次的选择 + 新模型 + 默认模型，计数 `已选 x/8`），
  未选中的模型以 `visibility="hide"` 写入——不出现在选择器，但仍在目录里（可作默认模型 / `codex -m <id>` 指定）；
  选择结果按 Provider 记住，切换网关后各自沿用（不互相覆盖），**网关新增模型**仍会触发一次挑选。
  想主动改选（不超上限时）用 Codex 卡片的 **选模型** 按钮，只写 models.json 的可见性，不动 config.toml
- **切换 Provider 时 model 跟随**：config.toml 顶层的 `model` 不在新网关模型列表里（旧网关的模型已失效）时自动改写为默认模型并在日志里显示 `model: 旧 → 新`；
  仍在新列表内则保留（尊重你在 Codex 里的选择）；`models.json` 里旧 provider 名下的下架条目一并清理，不在选择器里残留

### MCP 工具（DeepSeek 联网搜索）

把算力平台的「网页搜索 / 网页抓取」以 MCP 工具（`web_search` / `web_fetch`）接回各 Agent。
动机：走本网关的 Agent（尤其 Claude Code）用不了 Anthropic 服务端的 WebSearch（网关会 422），也没有内置搜索；
这个 MCP 直接调平台的 `/api/v1/tools/search` 与 `/tools/fetch`（协议与 DeepSeek 官方 Tools API 一致），**调用工具接口不占用模型额度**。
接口说明见 DeepSeek 官方 Tools API 文档（MCP 卡片右上角「接口文档」按钮由构建期配置注入，公开构建下不渲染；见 `docs/BRANDING.md`）。

- **包**：`@lphal/deepseek-tool-search`（stdio MCP，Node ≥ 20.19）；卡片上的安装图标/「安装」按钮会检测 npm 全局安装状态并一键 `npm install -g` 到**固定版本**（写进配置的也是这个版本，不追 latest）。
  **写入前必须已安装**：点「写入」或任一 Agent 芯片时先检测，未安装会弹「安装并写入」——同意则装完继续写，取消则一条配置都不写（依赖 npx 现拉会让各客户端首次启动超时）
- **凭据复用当前连接**：`DEEPSEEK_API_KEY` = 当前连接的 API Key，`DEEPSEEK_SEARCH_API_BASE_URL` / `DEEPSEEK_FETCH_API_BASE_URL` = 当前 Base URL 后接 `/tools`。
  写入前会先 `POST {base}/search` 探测：200=可用，401=Key 无效，402=额度不足，404=换下一个候选端点（`/api/v1/tools` → `/v1/tools`）；**切换连接后所有 Agent 的 MCP 条目会显示「待更新」**
- **写入位置**（只新增/更新 `deepseek-search` 这一条，其它 MCP server 与文件其余内容原样保留；外部改动过才备份 `.bak-*`）：

  | Agent | 文件 | 形状 |
  |---|---|---|
  | Codex | `~/.codex/config.toml` | `[mcp_servers.deepseek-search]` + `.env` 子表，带 `startup_timeout_sec = 120` |
  | Claude Code | `~/.claude.json`（**不是** settings.json） | 顶层 `mcpServers`（user scope） |
  | Pi | `~/.pi/agent/mcp.json` | `mcpServers` |
  | Oh My Pi | `~/.omp/agent/mcp.json` | `mcpServers` + `type: "stdio"` |
  | OpenCode | `~/.config/opencode/opencode.json` | `mcp.<name>`：`type:"local"`、`command` 数组、`environment` |
  | Grok | `~/.grok/config.toml` | `[mcp_servers.deepseek-search]` |
  | Hermes | `~/.hermes/config.yaml` | `mcp_servers.<name>` |
  | dsh | `~/.dsh/cordis.patch.yml` | `- insert:` 下挂 `@deepseek-ai/dsh-mcp-client` 实例（`id: deepseek-search-mcp`；写完用 YAML 解析校验，模型配置仍走 settings.yaml，互不影响） |
  | WorkBuddy | `~/.workbuddy/mcp.json` | `mcpServers.<name>`：`type:"stdio"` + `command`/`args`/`env`。桌面端只认这个文件，且**必须无 BOM**（带 BOM 时它的 `JSON.parse` 会整份失败，日志写「解析…失败，沿用上次结果」）；新导入/改动的条目要在界面里**批准一次**（按 config hash 记信任）才会真正连 |
  | CodeBuddy | `~/.codebuddy/.mcp.json` | `mcpServers.<name>`，**文件带点**。实测 `codebuddy mcp add-json -s user` 落盘就是这里；`~/.codebuddy/mcp.json`（不带点）CLI 完全不读 |
- **入口**：卡片行内「写入」= 写入**已接入本 app** 的 Agent（模型配置未接入的自动跳过）；下方 10 个客户端芯片可单独点击写入（绿=已接入、橙=待更新、灰=未写入）。写入前先过安装门禁（见上），通过后才弹「确认写入」；
  「移除」一次清掉各 Agent 的该条目（保留其它 MCP server）。进入 MCP 卡片视口时自动检测安装状态与各 Agent 写入状态（15s 节流）

### 配置写入保留策略

- 所有写入为**合并式补丁**：只 upsert 本工具管理的键——块内你自己加的键、注释、模型条目内的自定义字段（如 per-model 参数）原样保留；
  其他 provider、顶层键、其他 `[model.*]` 块一概不动
- 模型条目按 id 识别合并；归属本工具的条目在网关下架后会随同步移除，**非本工具写入的条目/模型块一律保留**
  （Codex `models.json` 按 description 前缀识别归属，Grok 按 `model_provider` 识别，WorkBuddy / CodeBuddy 按条目 `vendor` 识别归属——**同 id 的外部条目跳过不覆盖**，Hermes 按 `providers.<name>` 识别归属，其余按模型列表归属）
- **归属与残留清理**：Codex 目录条目按 `<provider 名>: …` 前缀 + **本 app 家族署名尾**（`— openai-compatible gateway` / `— /responses OK` / `— /responses not selected`）判定归属。**三个条件同时满足**才清理：① 署名属本 app 家族 ② 该 provider 名既不是当前值、也不在 `knownProviders` 里（典型：那套配置已被删）③ 该模型已不在网关模型列表。同时移除 config.toml 里对应的 `[model_providers.<name>]` 残留段。用户手写、或没有本 app 署名的条目/段一概不动
- 全量「配置」与「同步」遵循同一套规则；密钥文件（`.env` / `auth.json` / `.credentials.yaml`）不备份、固定 0600

### 升级 / 安装（按现有安装方式）

- 安装图标变**橙色 ↑** 表示该 Agent 有新版本（tooltip 显示 v1 → v2 与安装方式），点击按现有安装方式升级：npm 全局（fnm/nvm 多版本安全，带 `--prefix <nodeRoot>`）/ pnpm / bun / Homebrew / 官方自更新 / npx 缓存刷新
- **未安装**的 Agent 点击图标可一键安装：按官方方式（curl 脚本 / npm / bun / brew），多方式时弹窗选择
- 标题行的「**升级**」按钮（有可升级项时才出现）**批量升级**全部可升级 Agent（升级中图标进入 loading 脉冲状态）
- **OpenCode 安装方式**：有 npm 时只给 `npm install -g opencode-ai`；无 npm 的机器才提供备用方式（macOS `brew install anomalyco/tap/opencode`、Windows winget `SST.opencode`）。升级按已装方式（npm 全局 → `npm update -g`；brew → `brew upgrade`；winget → `winget upgrade --id`；官方二进制 → `opencode upgrade`）
- **Pi 扩展更新**：Pi agent 卡片安装图标旁的橙色 `ext` 角标 = 更新 Pi 扩展（packages），点击确认后执行 `pi update --extensions`（即点即更，无需版本检测；**pi 本体无更新时也可单独更新扩展**）；点击 Pi 主图标升级 pi 时，升级成功后会自动**顺带更新扩展**
- 升级/安装过程**逐行实时输出到底部日志面板**，不依赖预装任何辅助工具

### DeepSeek 官方特配

pi 与 omp 的 DeepSeek 模型按 **DeepSeek 官方接入指南**写入优化配置：thinking 等级锁定（`minLevel: high / maxLevel: xhigh / mode: effort`）+ 完整 compat 块（`supportsToolChoice: false` 等三关键字段，缺省思考模式下工具调用会 400）+ pi 的 `thinkingLevelMap`，并自动去 `/v1`（omp）。

### 网关兼容层（已知网关缺陷的请求形状修正）

canonical 模型表（gist）只记**模型官方规格**；某些网关/渠道的实测行为与规格不符，修正放在两处本地层，不入 canonical、不受 `sync:models` 覆盖，网关修好后删对应条目即回到原生形状：

| 网关缺陷 | 表现 | 本项目的兼容处理 |
|---|---|---|
| **网关的 `/responses` 端点对任何模型都不执行工具调用**（2026-10-10 逐模型复测：claude-opus-5.5 / kimi-k3 / glm-5.3 / deepseek-v4.1-flash / gpt-6 系一个不落——nested（chat 形）工具只回纯文本、扁平 Responses 形直接 400/422） | Codex 每个回合都带工具 → 透传到该端点等于不可用；而 Codex 已移除 `wire_api = "chat"`，只能发 Responses | `CODX_PROXY_CONVERT_PATTERN` 默认 `*`：**全部模型**由转换代理 Responses→Chat，推理走网关卡 `/chat/completions`（实测各模型工具调用正常），`/responses` 只是对 Codex 的对外接口 |
| `gpt-6-sol` / `gpt-6.1-sol` 在 `/chat/completions` 上**拒收 `reasoning_effort="none"`**（只收 low..max），**省略该参数也不稳**（4 次里 3 次 400），且**带工具时拒收 `temperature`/`top_p`**（4/4 400） | 带工具的 agent 请求失败；错误文案会误导（网关有时回「requires /v1/responses」、有时回「does not support 'none'」，实际收到的都不是 none） | `src-tauri/src/proxy.rs` 的 `gpt6_caps()` 按 **id** 决定形状：带工具时把 none/minimal/省略一律落到下限 `low`，并剥掉采样参数；pi/dsh/omp 侧由 `GATEWAY_OVERLAYS` 的档位表写成 `off/minimal→low … xhigh→max` + `supportsReasoningEffort: true` |
| `gpt-6-luna`（特定渠道）历史缺陷：**function tools 与 `reasoning_effort` 互斥**，省略按非 `none` 处理（2026-09-24/29 实测） | 当时带工具的请求省略/`low`/`high` 均 400，只有显式 `none` 可用 | **2026-10-10 复测：互斥已不成立**（带工具时 none/low/high/省略均 200 且出 `finish_reason=tool_calls`）→ 已去掉「全档位 none」与「无思考」标记，luna 现在带工具也能思考；只保留「档位必须落在该 id 接受的集合内（minimal→low）」，以及代理侧对它的采样参数剥离（`temperature` 只认默认 1） |
| `gpt-6` 族：`max_tokens` 只认 `max_completion_tokens` | 旧形状请求直接 400（同网关 `glm-5.3` 照收，规则不外溢） | Codex 侧转换代理对该族一律发 `max_completion_tokens`；**`response_format` 照常映射**——json_schema 在 chat 路由实测可用 |
| 流式请求挂起（30~60s 连 HTTP 状态都不回） | 客户端只能干等到总超时 | 转换代理对**流式**请求的「上游响应头 / SSE 首字节」设 60s deadline，超时即回明确错误；上游以 200 + 带内 `{"error":…}` 返回时转成 `response.failed` 并保留原始 message，不退化成笼统报错 |
| 网关把同一模型轮换到多条渠道，只有部分渠道配好了工具路由 | **同一请求体**在同一窗口内怎么发都失败，窗口过去后又怎么发都成功（2026-10-10 实测：一次窗口持续 **35 分钟以上**，期间 `gpt-6.1-sol`/`gpt-6-sol` 带工具的请求 100% 失败，而同一分钟的 `gpt-6-luna`、glm-5.3、claude-opus-5.5、kimi-k3 全部正常）——客户端看到的就是随机 400 | 转换代理先按上游文案识别（`requires /v1/responses…`、`reasoning effort must be low, medium, high, xhigh, or max`、`Model resources are currently busy`、`Insufficient quota…`）后**原样重发同一个 body**（最多 2 次、退避 1s/2.5s）；只检查 400/503 的前 4 KiB —— 2xx 的响应体可能是未结束的 SSE 流，一律不碰。**窗口比重试预算长时，客户端侧无解**：要么等网关修（同族的 luna 正常，说明是 Sol 那两个 id 的渠道没配好），要么在支持替代模型的入口（如 synapse 的 `model_health.fallbacks`）把 Sol 临时换成可用模型 |

**上游确定不改时：代理自己补上那层路由（工具调用模拟）**。窗口期内这两个 id 的原生工具调用
彻底不可用，而缺失的「chat→responses 路由」本质只是"把工具告诉模型、再把结构化输出还原回来"——
转换代理现在自己做这件事：模型被连续 2 次渠道轮换失败标记为不可用后，**工具定义搬进 system 提示词**
（附 JSON Schema 与严格回复协议）、工具历史重塑成纯文本、模型按协议回的载荷解析回真正的 `tool_calls`，
再交给既有的 chat→responses 转换器（流式走合成 chat 分片，复用同一套事件序列）。

- **只在两个 Sol id 上生效**（`EMULATION_MODELS`），且**只在该模型被标记不可用期间**——原生健康时完全不介入；
- 标记有 5 分钟冷却，冷却到期只做**一次不重试**的原生探测：失败立即重新标记，成功则清除；
- 模型回复没按协议来（用文本作答）时**原样透传**，不伪造调用；
- 错误判定**锚定在网关自己的整句模板**上（模型名槽位单独校验字符集与长度）——错误体是客户端可影响的
  （网关会回显模型名/参数值），而命中会写进跨请求的全局状态，所以不能被回显内容骗到；
- **流式请求的失败也要认**：网关对「流式请求的上游失败」先回 200 响应头，错误以首个 SSE 帧的形式
  数秒后才到（实测 ~4.6s，实测文案 `Provider returned 400`）——按状态码根本看不到它。现在字节流被
  原样透传的同时，首帧判定实时落地：错误帧记失败（并触发后续请求的模拟接管），真实帧记成功；
  不等待、不改一个字节（2026-10-12 修复，此前该形态完全绕过全部韧性机制）；
- 活网关实测（2026-10-12 窗口内，原生 100% 失败时）：首轮出 `function_call`、第二轮带工具结果正常续答、
  流式事件含 `response.function_call_arguments.delta/done`；模型偶尔改用文本作答时按文本透传。

**gpt-6 族在各客户端能不能用**（2026-09-29 首次逐客户端取证；**2026-10-10 复测后多条结论已变**，下表按复测更新，未复测项标 ❓）：

| 客户端 | 结论 | 依据 |
|---|---|---|
| Codex（自建网关） | ✅ 能 | 转换代理全模型转 Chat；gpt-6 族按 id 发合规档位与 token 字段。官方账号模式下 Codex 不走本机代理，与它无关 |
| pi / dsh / omp（pi-ai 系） | ✅ 能 | 配置按 id 写全档位表（luna：`off=none`、`minimal=low`、其余同名；Sol：`off/minimal=low`、`xhigh=max`），token 上限落到 `max_completion_tokens` |
| Claude Code（`/api/anthropic`） | ✅ 能（2026-10-10 复测） | 直连网关 Anthropic 挂载实测：luna / gpt-6-sol / gpt-6.1-sol 带 `tools`（含 `thinking` 与 system 提示）均返回 `stop_reason=tool_use`。不开 Claude 代理时走这条直连；开启后改由本机 17322 代理转成 Chat Completions（模型按角色映射），网关没有 Anthropic 挂载时也能用 |
| OpenCode / Grok CLI | ❓ 待复测 | 2026-09-29 的「发 `max_tokens`、不带 `reasoning_effort` → 400」是在旧约束下测的；10-10 复测显示该约束已大幅放宽（`max_tokens` 照收、省略 effort 多数可用），旧结论未复现，待重新抓包 |
| Reasonix | ❓ 未验证 | 本机与另一台测试机都未安装（无法抓包）；它的请求形状未知 |

**残余限制（网关侧，客户端改不掉）**：`gpt-6-sol` / `gpt-6.1-sol` 的工具回合在网关 `/chat/completions` 上**仍会间歇 400**——用记录型转发器验证过：本项目发出的形状已是 `reasoning_effort=low` + `tools` + 无采样参数（实测该形状可 4/4 成功），但网关会在几分钟内换成另一个渠道并回「tool calling requires /v1/responses or configured Chat-to-Responses routing」。需要网关侧打开那条 chat→responses 路由，或接受重试。luna / glm / claude 等同网关其他模型不受影响。

### 备份还原

- **按需备份，不重复备份自己的产物**：写入前比对内容指纹——文件当前内容就是本 app 上次写入的（频繁切换 Provider 覆盖的通常正是这种）则**不新建备份**（最初/上次外部改动前的备份仍在）；
  只有检测到**外部改动**（手工编辑、其它工具写入）时才备份为 `.bak-<时间戳>`；文件不存在（首次写入）无备份
- 还原弹窗每条备份支持 **应用（二次确认）/ 改名 / 删除（二次确认）**
- **「清理自动备份」**：每个文件保留最近 10 个自动备份（`.bak-<时间戳>` 与还原前快照 `.bak-pre-restore-*`），列出待删清单 + 二次确认；
  **手动重命名的备份**（如 `.bak-mcp-disable`）不受影响，历史堆积可一键收拾
- 点击条目打开**查看/编辑**：带行号的配置编辑器，保存/应用均按扩展名校验 **JSON / TOML / YAML** 格式（错误 toast 提示并停留编辑状态）
- 还原时仍会先把当前文件备份为 `.bak-pre-restore-*`（还原是你主动选择的动作，这一步不省）

### 新手引导

- 未配置网关时显示**悬浮引导条**（可关闭），步骤一目了然
- 「模型列表」「工具接入」卡片在**网关连接成功前置灰锁定**（蒙层不可交互），连接成功自动解锁

### 日志面板（底部）

- 操作日志实时滚动输出；**拖拽把手调整高度**，把手上 chevron 按钮单击展开到半屏/收起
- **普通 / 原始 双视图**（把手右上角切换，选择记进配置长期生效）：
  - **普通**（默认）：把日志翻译成非开发人员也看得懂的话——`读取失败 /x: No such file` → 「文件不存在（该工具可能还没安装，或还没配置过）」、`备份: …` → 「改动前的文件已备份…」、`HTTP 401` → 「密钥无效或已过期」、`Invalid or malformed JSON (line 52, column 3)` → 「配置文件第 52 行附近格式不对（常见是多了或少了逗号）」；npm `notice/warn` 之类噪音直接省掉，路径里的 `$HOME` 缩成 `~`
  - **原始**：终端风格黑底白字，完整原文，排错与反馈 issue 用
  - 翻译规则表在 `src/core/log-text.ts`：**一条规则 = id + 正则 + 输出 + 自测样例**，测试会自动跑每条样例；**未命中的行一律原样保留**，所以各工具自己吐的 raw 报错不会被吞掉（宁可露原文，也不猜错）
- 整块面板**无边框无底卡片**：视觉上只保留日志区本身——普通视图白底、原始视图黑底，顶部把手与页面同底（不再有白边）

### 调试模式与 MCP

header 右侧的「调试」开关（默认关）会在 **127.0.0.1:17324** 起一个本地接口，供 MCP / 脚本读取 app 状态：

| 接口 | 说明 |
|---|---|
| `GET /health` | 版本、端口、可用动作 |
| `GET /config[?reveal=1]` | 当前 `config.json`；默认把 API Key/Token 替换为掩码，`reveal=1` 返回原值 |
| `GET /logs?limit=200` | 界面底部日志的最近 N 行（前端推送到后端环形缓冲） |
| `GET /agents` | 各 Agent 配置检测快照（状态 / 实际与期望 baseUrl / Key 是否一致） |
| `POST /action` + `GET /action/:id` | 触发白名单动作：`snapshot_agents` / `detect_agent` / `refresh_models` / `get_state` / `ping` |

配套 MCP 服务器（无额外依赖，Node 18+）：

```bash
node scripts/axon-mcp.mjs --print-config
# → {"mcpServers":{"axon":{"command":"node","args":["<repo>/scripts/axon-mcp.mjs"],"env":{"AXON_DEBUG_URL":"http://127.0.0.1:17324"}}}}
```

把输出贴进 Claude Code / 任意 MCP 客户端即可使用 `axon_health`、`axon_config`、`axon_logs`、`axon_agents`、`axon_action` 五个工具。接口只监听回环地址；关闭调试开关即停止监听。

## 截图

> 以下为 **脱敏 mock 数据**渲染（不包含任何真实凭据）。

| 主界面 | Claude 模型映射 |
|---|---|
| ![主界面](docs/screenshots/main.png) | ![Claude 模型映射](docs/screenshots/claude-mapping.png) |

| 配置确认 | 备份还原 |
|---|---|
| ![配置确认](docs/screenshots/confirm.png) | ![备份还原](docs/screenshots/restore.png) |

| 配置编辑器（行号 + 格式校验） | MCP 工具（DeepSeek 联网搜索） |
|---|---|
| ![配置编辑器](docs/screenshots/cfg-editor.png) | ![MCP 工具](docs/screenshots/mcp.png) |

## 使用

1. 首次打开会自动弹出「连接管理」，填入 Provider 名、Base URL、API Key（可选填 Anthropic 端点）；之后点 header 的网关状态可随时打开
2. 点「连接并保存」拉取模型列表（自动应用 Doubao 过滤并保存配置）
3. 在「工具接入」点对应 Agent 的「**配置**」（Claude 会弹出角色映射）并确认，写入其官方配置文件；
   只更新模型列表（不动 base_url / 密钥）时点该 Agent 的「同步」，或标题行「同步模型」一次全同步
4. 换网关:点 header 网关状态 → 在「连接管理」里切换或新建一套连接 → 「连接并保存」→ 逐个 Agent 点「配置」改写;Codex 想临时用官方账号,点它行右侧的「官方账号」即可(切回点「自建网关」)
5. 安装图标变橙色 ↑ 时点击升级；未安装的 Agent 点击图标选择官方方式安装
6. 需要时点「还原」从备份恢复（支持改名 / 删除 / 编辑备份内容 / 清理自动备份）

## 下载 / 升级

### Homebrew(macOS,推荐)

```bash
brew tap dncore/axon-llm-dispenser
brew trust dncore/axon-llm-dispenser   # 授权 tap 执行安装脚本(postflight 自动移除 quarantine)
brew install --cask axon-llm-dispenser
```

### 手动下载

从 [Releases](../../releases) 下载对应平台便携包，解压即用（免安装）：

| 平台 | 产物 |
|------|------|
| macOS | `axon-llm-dispenser-macos-<版本>.zip`（`.app`，ad-hoc 签名） |
| Windows | `axon-llm-dispenser-windows-<版本>.zip`（便携 exe） |

> macOS 首次打开：右键 →「打开」→「打开」；或 `xattr -dr com.apple.quarantine /Applications/Axon.app`。

### 应用内更新提示

App 会自查新版并给出提示，无需自己盯 Releases：

- **窗口内**：header 右侧出现「发现新版本 vX.Y.Z」提示条；macOS 一键 `brew upgrade --cask`（升级中拦截退出、完成后自动重启），Windows 跳转下载页手动替换便携 exe。窗口从托盘/后台恢复可见或获得焦点时自动重查（30 分钟节流）。
- **托盘**：后台常驻（关窗仅隐藏 / 自启 `--background`）时看不到窗口提示条，检测到新版会把托盘提示改成「Axon LLM dispenser — 发现新版本 vX.Y.Z」，并给托盘菜单加一项「发现新版本 vX.Y.Z」（点击打开主界面升级）。启动约 15s 后首查，此后每 6 小时一次；离线/网络不通时保持现状不误报。

## 从源码构建

```bash
# 前置:Node 20+、Rust、macOS 需 Xcode
npm install
npx tauri dev      # 开发运行
npx tauri build    # 产物 .app/.dmg(macOS) 或便携 zip(Windows, 经 CI)
```

测试: `npx vitest run`（前端纯函数） + `cd src-tauri && cargo test`（Rust: 配置校验 / 升级分类 / CLI 检测）

UI 冒烟: `npm run smoke:ui` —— 无头 Chrome 打开真实构建产物、mock 掉 Tauri IPC（内存文件系统），
跑三组交互断言：**主界面布局**（窗口 1280×800 下每个工具行的动作按钮不折行、不溢出卡片）、**Codex 可见模型上限**（超限弹选择框 / 上限内勾选 / 写盘可见性 / ESC 取消 / 不超限不打扰 / 新增模型再次触发）、
**配置写入与备份策略**（Claude 角色映射写入 / model 跟随改写 / 旧配置迁移 / 残留 provider 清理 / 内容未变不重复备份 / 清理自动备份保留最近 10 个）。
需要系统 Chrome/Chromium（或用 `CHROME_BIN=` 指定）；脚本在 `scripts/ui-smoke/`。

## 技术栈

- **Tauri v2** + TypeScript (Vite)，vanilla UI
- 核心配置逻辑为**纯函数**（`src/core/`）：各 Agent 的配置补丁 + 模型元数据推断 + 配置一致性检测，`vitest` 覆盖
- Agent 升级/安装逻辑移植自 [agent-update-way](https://github.com/dncore/agent-update-way)（auway）：安装管理器分类 + 对应升级命令，`cargo test` 覆盖
- 适配：macOS / Windows

## License

[MIT](LICENSE)
