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
| 流式请求挂起（30~60s 连 HTTP 状态都不回） | 客户端只能干等到总超时 | 对**流式**请求的「上游响应头 / SSE 首字节」设 60s deadline，超时即回明确错误；上游以 200 + 带内 `{"error":…}` 返回时转成 `response.failed` 并保留原始 message |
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
