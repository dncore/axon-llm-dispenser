# 网关兼容层

canonical 模型表（gist）只记**模型官方规格**。某些网关/渠道的实测行为与规格不符，修正放在两处本地层：
`src/core/models.ts` 的 `GATEWAY_OVERLAYS`（配置侧）与 `src-tauri/src/proxy.rs` 的 `gpt6_caps()`（代理侧）。
两处都不入 canonical、不受 `npm run sync:models` 覆盖——网关修好后删掉对应条目即回到原生形状。

## 已覆盖的网关缺陷

| 缺陷 | 表现 | 处理 |
|---|---|---|
| `/responses` 端点对任何模型都不执行工具调用（逐模型复测，claude-opus-5.5 / kimi-k3 / glm-5.3 / deepseek-v4.1-flash / gpt-6 系全部命中：nested 工具只回纯文本，扁平 Responses 形直接 400/422） | Codex 每回合都带工具，透传到该端点等于不可用；而 Codex 已移除 `wire_api = "chat"`，只能发 Responses | `CODX_PROXY_CONVERT_PATTERN` 默认 `*`：全部模型由转换代理 Responses→Chat，推理走网关卡 `/chat/completions`，`/responses` 只作对 Codex 的对外接口 |
| `gpt-6-sol` / `gpt-6.1-sol` 拒收 `reasoning_effort="none"`（只收 low..max），省略该参数也不稳（4 次里 3 次 400），带工具时拒收 `temperature` / `top_p`（4/4 400） | 带工具的 agent 请求失败；错误文案误导（网关有时回「requires /v1/responses」、有时回「does not support 'none'」，实际收到的都不是 none） | `gpt6_caps()` 按 **id** 决定形状：带工具时把 none/minimal/省略一律落到下限 `low` 并剥掉采样参数；pi/dsh/omp 侧由 `GATEWAY_OVERLAYS` 写成 `off/minimal→low … xhigh→max` + `supportsReasoningEffort: true` |
| `gpt-6-luna` 的 function tools 与 `reasoning_effort` 曾互斥，省略按非 `none` 处理 | 早期带工具的请求省略 / `low` / `high` 均 400，只有显式 `none` 可用 | 该互斥已不成立（复测 none/low/high/省略均 200 且出 `finish_reason=tool_calls`），因此去掉了「全档位 none」与「无思考」标记。只保留「档位必须落在该 id 接受的集合内（minimal→low）」和代理侧的采样参数剥离（`temperature` 只认默认 1） |
| `gpt-6` 族：`max_tokens` 只认 `max_completion_tokens` | 旧形状直接 400（同网关 `glm-5.3` 两者都收，规则不外溢） | 转换代理对该族一律发 `max_completion_tokens`；`response_format` 照常映射（json_schema 在 chat 路由实测可用） |
| 流式请求挂起（30~60s 连 HTTP 状态都不回） | 客户端只能干等到总超时 | 对**流式**请求的「上游响应头 / SSE 首字节」设 60s deadline，超时即回明确错误；上游以 200 + 带内 `{"error":…}` 返回时：**首帧**（2s 内到达）直接改答 HTTP 状态（429 额度/限流、403 权限、400 provider 校验拒绝、其余 502），正文开始后的错误才收成 `response.failed` 并保留原始 message（同 synapse 的首帧预嗅，2026-12-25） |
| provider 校验拒绝在流式下只剩一句 `Provider returned 422`（真实原因如 `missing field \`arguments\`` 只随非流式响应返回） | 客户端只能看到无信息量的 422/502；且这类确定性拒绝被当成渠道轮换，重试并误标模型不可用 | `Provider returned 422` 不再算渠道轮换（不记失败、不触发模拟）；流式首帧 422 时用 `stream:false` 重放一次取回 provider 原文随 400 返回，重放若成功就直接把该 completion 合成流式响应返回（同 synapse v0.7.3） |
| 回放的 `function_call.arguments` 可能是 `""` / 空白 / `null` / 缺键 | 缺键会被 provider 反序列化拒绝（HTTP 422 `missing field \`arguments\``），空串在严格上游也会被当 JSON 解析；客户端每轮重放完整历史 → 该线程永久失败（2026-12-25 m4 实测） | 转换时统一归一为 `"{}"`（同 synapse v0.7.3）；Claude 路径的 `tool_use.input` 为 null/缺失时同样给 `"{}"` |
| 回合中改 goal 等操作把 user/developer 消息插进 `function_call` 与 `function_call_output` 之间（Codex 实测 2026-12-15） | chat 要求 role=tool 紧跟 assistant `tool_calls`，否则 400 `Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`；每轮重放同一历史 → 永久失败 | 转换后把回答这组调用的 tool 消息挪回 assistant 正后面，被打断的消息按原序排后；调用凑不齐（缺输出/中间夹另一工具回合）的块原样不动（同 synapse v0.7.1） |
| 上游错误信封不止 OpenAI 形：网关/FastAPI 用 `{"detail":{"message","type","code"}}` 或 `{"detail":"…"}` | 转换路径原样透传会让 Codex 看原始 JSON；Claude 代理只认 `error.message` / `message` | 转换路径的非 2xx 错误重塑为 Responses 形 `{"error":{"code","message","type"}}`（状态码保留、message 取整齐全的原文）；Claude 代理共用同一套信封解析（同 synapse v0.7.3） |
| 同一模型被轮换到多条渠道，只有部分渠道配好工具路由 | 同一请求体在窗口内怎么发都失败，窗口过去后又怎么发都成功（一次窗口实测持续 35 分钟以上）——客户端看到的就是随机 400 | 按上游文案识别（`requires /v1/responses…`、`reasoning effort must be low, medium, high, xhigh, or max`、`Model resources are currently busy`、`Insufficient quota…`）后原样重发同一 body（最多 2 次，退避 1s / 2.5s）；只检查 400/503 的前 4 KiB——2xx 的响应体可能是未结束的 SSE 流，一律不碰。窗口比重试预算长时客户端侧无解 |

## 工具调用模拟

窗口期内上述两个 Sol id 的原生工具调用彻底不可用。缺失的「chat→responses 路由」本质只是
「把工具告诉模型、再把结构化输出还原回来」，所以转换代理自己做：

- 模型被连续 2 次渠道轮换失败标记为不可用后，**工具定义搬进 system 提示词**（附 JSON Schema 与严格回复协议），
  工具历史重塑成纯文本，模型按协议回的载荷解析回真正的 `tool_calls`，再交给既有的 chat→responses 转换器
  （流式走合成 chat 分片，复用同一套事件序列）
- 只在 `EMULATION_MODELS` 里的 id 上生效，且只在该模型被标记不可用期间——原生健康时完全不介入
- 标记有 5 分钟冷却，到期只做一次不重试的原生探测：失败立即重新标记，成功则清除
- 模型回复没按协议来（改用文本作答）时原样透传，不伪造调用
- 错误判定锚定在网关自己的整句模板上（模型名槽位单独校验字符集与长度）——错误体是客户端可影响的
  （网关会回显模型名/参数值），而命中会写进跨请求的全局状态，不能被回显内容骗到
- 流式请求的失败也认：网关对「流式请求的上游失败」先回 200 响应头，错误以首个 SSE 帧的形式数秒后才到
  （实测约 4.6s，文案 `Provider returned 400`），按状态码根本看不到。现在字节流原样透传的同时做首帧判定：
  错误帧记失败并触发后续请求的模拟接管，真实帧记成功；不等待、不改一个字节

## 各客户端可用性

| 客户端 | 结论 | 依据 |
|---|---|---|
| Codex（自建网关） | ✅ | 转换代理全模型转 Chat；gpt-6 族按 id 发合规档位与 token 字段。官方账号模式下不走本机代理，与此无关 |
| pi / dsh / omp | ✅ | 配置按 id 写全档位表（luna：`off=none`、`minimal=low`、其余同名；Sol：`off/minimal=low`、`xhigh=max`），token 上限落到 `max_completion_tokens` |
| Claude Code（`/api/anthropic`） | ✅ | 直连网关 Anthropic 挂载实测：luna / gpt-6-sol / gpt-6.1-sol 带 `tools`（含 `thinking` 与 system 提示）均返回 `stop_reason=tool_use`。不开 Claude 代理时走直连；开启后改由本机 17322 转成 Chat Completions，网关没有 Anthropic 挂载时也能用 |
| OpenCode / Grok CLI | ❓ 待复测 | 早期「发 `max_tokens`、不带 `reasoning_effort` → 400」的约束已大幅放宽，旧结论未复现，待重新抓包 |
| Reasonix | ❓ 未验证 | 未安装，无法抓包；请求形状未知 |

## 残余限制（网关侧，客户端改不掉）

`gpt-6-sol` / `gpt-6.1-sol` 的工具回合在 `/chat/completions` 上仍会间歇 400。用记录型转发器验证过：
本项目发出的形状已是 `reasoning_effort=low` + `tools` + 无采样参数（该形状实测 4/4 成功），
但网关会在几分钟内换成另一个渠道并回「tool calling requires /v1/responses or configured Chat-to-Responses
routing」。需要网关侧打开那条 chat→responses 路由，或接受重试。luna / glm / claude 等同网关其他模型不受影响。
