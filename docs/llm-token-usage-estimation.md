# 大模型 token 用量的来源、缺失与估算：各家做法调研

## 一、问题与结论

计费网关按 token 收费，最可靠的数据来自上游在响应里报告的 `usage`。本文梳理三个问题：上游的用量何时会拿不到；拿不到时上游本身怎么计费、各家网关和观测平台怎么处理；为什么本地估算难以准确，同一模型在不同平台上的计数也不一样。调研于 2026-11-28，只采用官方文档、源码与官方人员的公开回复，每条结论在第七章附出处。

结论：

1. **上游报告的 usage 是唯一可信的计费依据**，各家官方都把本地计数定位为估算（[A1][A2][A4][A5]）。
2. **用量缺失的主要场景是流式请求在最后的 usage 事件前中断**：OpenAI、DeepSeek、方舟等都只在流的末尾给出用量（[A9][A4][A6]）。
3. **中断不等于免费**：方舟明确对“客户端中断前已生成的 token 和全部输入 token”计费，非流式请求中断同样计费；OpenAI 后台照常记账，只是流里拿不到（[A6][A3]）。
4. **网关分两派**：Envoy、Cloudflare、Langfuse（2026-11 起）不估算，缺失就标记为缺失；new-api、LiteLLM、Kong 在缺失时用本地分词估算兜底（[B5][B6][B7][B2][B3][B8]）。
5. **估算偏差的主要来源不是词表，而是聊天模板与平台注入的内容**：消息格式开销、默认系统提示、工具定义、思考与工具调用的分隔符都计入上游用量，而本地只数消息文本（[A1][A2][A5][C1]）。这些因平台而异，同一模型换平台托管，开销也会不同。

## 二、上游平台：用量从哪来、何时缺失

### 2.1 用量只在流的末尾到达

| 平台 | 流式用量的位置 | 出处 |
| --- | --- | --- |
| OpenAI Chat Completions | 需要 `stream_options.include_usage`；只有最后一个 chunk 带 usage，且该 chunk 的 `choices` 为空 | [A9] |
| Anthropic Messages | `message_start` 给出初始值，`message_delta` 给出最终输出 | [A7] |
| DeepSeek | 最后一个内容 chunk 携带整次请求的 usage | [A4] |
| 火山方舟 | `stream_options` 开启后在末尾返回 | [A6] |

因此流在末尾之前断开，客户端和中间网关都拿不到用量。OpenAI 的 API 参考写明：“如果流被中断或取消，你可能收不到包含整次请求 token 用量的最后一个 chunk”（[A9]）。官方支持人员的回复：“如果流在完成前被取消或中断，最终的 usage 不会发出……计费仍在后端记录，这只影响不完整的流里返回什么”（[A3]）。

### 2.2 中途取消时上游怎么计费

- **火山方舟**（官方 FAQ，[A6]）：
  - 客户端中断（主动或超时）：服务端感知后终止生成，“服务端已生成的 token 以及输入给模型处理的 token 会被计费”，中断到中止之间可能还会多生成若干 token。
  - 非流式请求中断：客户端收不到任何结果，但“会产生输入 token 和生成但未输出的 token 费用”。
  - 服务端因审核等原因中止：已生成的 token 计费。
  - RPM / TPM 超限等报错：不会开始生成，不计费。
- **OpenAI**：后端照常记账；后台模式（`background=true`）的响应取消后，可在一段时间后通过 `responses.retrieve` 查到用量，官方复现约 45～50 秒后才出现（[A3]）。社区经验是断开后可能还有两三个在途 token 计费（[A8]，非官方）。
- **OpenRouter**（[B1]）：对支持取消的上游（OpenAI、Azure、Anthropic、DeepSeek 等），断开连接会“立即停止模型处理和计费”；对不支持取消的上游（AWS Bedrock、Google、Mistral 等）以及所有非流式请求，“模型会继续处理，你将为完整响应付费”。

### 2.3 官方计数接口与口径：都是估算

| 平台 | 本地 / 预估计数方式 | 官方对准确度的说明 | 出处 |
| --- | --- | --- | --- |
| OpenAI | tiktoken；消息格式开销按每条消息 3、每个 name 1、回复前缀 3 计 | “计数方式可能随模型变化，应视为估算，不是长期保证”；使用 functions 会额外消耗 token | [A1] |
| Anthropic | `/v1/messages/count_tokens`，免费、有独立限流 | “token 数是估算，实际可能有小幅差异”；可能包含 Anthropic 为系统优化自动加的 token，这些 token 不计费；4.7 起分词器变化，同一文本多约 30% | [A2] |
| Gemini | `countTokens` | 系统指令、思考、工具声明与调用、响应 schema、历史消息都会计入“隐藏”token | [A5] |
| DeepSeek | 提供离线分词器；经验比例英文约 0.3 token/字符、中文约 0.6 | “实际 token 数以模型返回的 usage 为准” | [A4] |
| 火山方舟 | Token 计算器与分词 API | 不同模型分词策略不同，同一段文本 token 数不同 | [A6] |

### 2.4 为什么同一模型在不同平台上计数不同

- **聊天模板**：消息在分词前会被模板渲染成一段带控制 token 的序列（如 `<|user|>`、`<|assistant|>`），“不同模型可能使用不同的格式或控制 token，即使从同一个基座微调而来”；生成前还会追加助手回复的起始标记（`add_generation_prompt`）（[C1]）。
- **平台注入**：平台可能在服务端加入默认系统提示、优化用的 token 等，客户端不可见（Anthropic 明确提到这类 token，且不计费，[A2]）。
- **思考与工具**：思考过程计入输出；工具定义、调用和结果计入输入或输出（[A5]）；工具调用和思考段落在模型内部有分隔 token，客户端拿到的是拆开后的字段。
- **分词器版本**：同一厂商换代也会变（Anthropic 4.7，[A2]）。

我们在方舟上的实测（第五章）印证了这一点：单条消息的请求，`prompt_tokens` 比消息文本多出固定的 29（doubao）和 83（DeepSeek）个 token，远大于 OpenAI 约定的 7。

## 三、网关与观测平台的做法

| 产品 | 上游用量缺失时 | 要点 | 出处 |
| --- | --- | --- | --- |
| Envoy（AI 协议过滤器） | 不估算 | “Envoy 不自己数 token”，计数完全来自上游且未经验证；重置或中途放弃的流不发布任何用量；用于计费时需要独立核验 | [B5] |
| Envoy AI Gateway | 不估算 | 配置了成本指标时强制改写请求，把 `include_usage` 设为 true | [B9] |
| Cloudflare AI Gateway | 不估算 | 成本只对响应里带 token 数的请求计算 | [B6] |
| Langfuse | 2026-11 起不再估算 | 退役自动分词估算：思考模型和缓存计价下，估算会产生错误成本并掩盖埋点问题；改为明确提示“未提交用量” | [B7] |
| OpenRouter | 以上游原生计数计费 | 计费基于上游原生分词器的 token 数，而非统一的 GPT 分词计数；取消行为见 2.2 | [B1][B10] |
| LiteLLM | 本地分词估算 | `token_counter` 按模型选分词器，没有时默认 tiktoken；曾漏计流式估算中的思考 token（PR #38676）；按聊天模板精确计数的提议未被采纳（issue #19332） | [B2][B3][B11] |
| new-api | 本地估算 | 见下 | [B12][B13][B14] |
| Kong AI Gateway | 流式时估算输出 | 测试用例注明流式统计中的 completion tokens 来自估算 | [B8] |
| Helicone | 要求开启 `include_usage` | 流式成本需要请求里带 `include_usage` 或使用其头部配置 | [B4] |

new-api 的做法最完整，值得单独展开：

- **计数**（`tokenkit`，[B12]）：
  - GPT 系列用 tiktoken 精确计数；Claude、Gemini 按字符类别（单词、数字、汉字、标点、换行等）加权估算，权重用 54 段真实 agent 会话与上游 usage 校准，平均误差 3%～5%。
  - 其他模型（包括 DeepSeek 等）沿用旧的 OpenAI 权重，没有校准。
  - 短文本误差会更大。
- **结构开销**：输入侧按每条消息 3、每个 name 3、再加 3 计（`service/token_counter.go`）；流式缺少用量时，输出 = 已转发的 content 与 reasoning 文本的估算，加上每个工具调用固定 7 个 token（`relay/channel/openai/relay-openai.go`）。
- **计费规则的演进**：
  - PR #7427（已合并，[B13]）：流在最终 usage 前断开时，把工具调用参数、推理摘要、拒答等都计入估算；只要上游已经开始生成且没有显式失败，就按估算的输入计费，理由是“上游一旦开始生成就已对输入计费”；“金额与实际交付内容成比例，而不是与输出无关的预扣数”；显式 `failed` 则全退。
  - PR #4199（未合并，[B14]）与 issue #4168：曾对“没有任何输出就失败”的流按估算输入计费，一天误扣 99 个用户约 191 美元；修复方向是没有发出任何 chunk 的异常结束不计费。

## 四、可借鉴的做法

1. **先尽量拿到上游真实用量，再考虑估算**：
   - 强制开启流式用量（Envoy AI Gateway 的做法；AgentGateway 也会向上游补上 `include_usage`）。
   - 客户端断开后继续读完上游的流以拿到 usage。OpenRouter 对不支持取消的上游就是这样，代价是上游生成完整内容并全额计费。
   - 事后对账：OpenAI 取消后可查询到延迟出现的用量；各家平台的账单与用量导出可以作为最终核对依据。
2. **估算只做兜底，并显式标记**：Langfuse 放弃估算的理由，以及 Envoy “计费需要独立核验”的提示，都说明估算值不能和真实用量混在一起；至少要能区分、能统计占比。
3. **计费口径向上游看齐**：
   - 上游报错不计费（方舟：超限等报错不会开始生成）。
   - 已开始生成的中断，按输入加已交付的内容计费（方舟 FAQ、new-api #7427）。
   - 没有任何输出的中断如何处理需要权衡：方舟对已处理的输入仍计费，new-api 为避免误扣选择了不计费。
4. **估算要覆盖思考与工具调用**：漏计思考 token 会让输出偏低（LiteLLM #38676）；工具调用有结构开销（new-api 每个调用固定 7）。
5. **准确度按“平台 + 模型”校准，并用真实流量验证**：词表正确时，主要误差是模板与平台开销，基本是常数；词表未知时，按字符类别加权并用真实 usage 校准（new-api 的方法）。

## 五、我们的实测（2026-11-28，火山方舟）

方法与数据详见 `docs/loom-plan.md` 19.12 与 `apps/loom/deploy/real/estimate.py`。

| 用例 | 网关估算输入 / 真实 | 网关估算输出 / 真实 | 计费偏差 |
| --- | --- | --- | --- |
| doubao 中文短提示 | 26 / 44 | 44 / 40 | −8% |
| doubao 中文长上下文 | 1,193 / 892 | 48 / 40 | +33% |
| deepseek 中文短提示 | 21 / 97 | 40 / 40 | −36% |

- DeepSeek 使用了正确的词表（tiktoken crate 自带 DeepSeek V4 词表），文本部分完全对上；差距全部来自开销：网关按 OpenAI 约定加 7，方舟实际多 83。
- doubao 词表不在 tiktoken 中，回退 o200k：固定开销偏差（29 对 7）叠加中文词表偏差（长文本多约 34%）。
- 开启网关的请求侧计数后，上游 400 的请求也带回了输入 token，需要在计费侧按状态码过滤。

## 六、对 loom 的启示

| 现状 | 建议 |
| --- | --- |
| 断流时优先用网关估算（`gateway_estimate`），没有估算则按预扣额（`reserve_estimate`） | 方向与 new-api #7427 一致。按预扣额兜底在“没有任何输出就断开”时偏高，应改为“只收输入估算”或不收，与 new-api #4199 的教训一致 |
| 上游 4xx/5xx 一律不计费 | 与方舟口径一致，保留 |
| 估算值与真实用量通过 `billing_basis` 区分 | 保留，并统计估算占比，作为是否需要校准的依据 |
| 网关估算使用 OpenAI 的固定开销 | 建议在网关按 provider / 模型配置开销；或在 loom 按“平台 + 模型”校准 |
| 只在拿不到用量时估算 | 可补充事后对账：定期拉取上游账单或用量导出，与 loom 的结算比对 |

## 七、参考资料

上游平台：

- [A1] OpenAI Cookbook, How to count tokens with tiktoken：<https://github.com/openai/openai-cookbook/blob/main/examples/How_to_count_tokens_with_tiktoken.ipynb>
- [A2] Anthropic, Token counting：<https://platform.claude.com/docs/en/build-with-claude/token-counting>
- [A3] OpenAI 社区，Cancelling Stream Does Not Show Usage（含 OpenAI_Support 回复）：<https://community.openai.com/t/cancelling-stream-does-not-show-usage/1377768>
- [A4] DeepSeek API Docs, Token & Token Usage：<https://api-docs.deepseek.com/quick_start/token_usage/>
- [A5] Google Cloud, Gemini local token counting（Accounting for "Hidden" Tokens）：<https://github.com/GoogleCloudPlatform/generative-ai/blob/main/gemini/token-counting/local_token_counting.ipynb>
- [A6] 火山方舟，常见问题（模型推理请求报错或者中断会计费么）：<https://ark.volcengine.com/region:cn-beijing/docs/modelark-faq>
- [A7] Anthropic, Streaming messages：<https://platform.claude.com/docs/en/build-with-claude/streaming>
- [A8] OpenAI 社区，API billing for streaming if I close connection midway（社区回复，非官方）：<https://community.openai.com/t/api-billing-for-streaming-if-i-close-connection-midway/624323>
- [A9] OpenAI API Reference, Chat Completions streaming events（`usage` 字段）：<https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events>

网关与观测平台：

- [B1] OpenRouter, Streaming（Stream cancellation）：<https://openrouter.ai/docs/api_reference/streaming>
- [B2] LiteLLM, Token Usage：<https://docs.litellm.ai/token_usage>
- [B3] LiteLLM PR #38676, guard reasoning tokens in estimated usage：<https://github.com/BerriAI/litellm/pull/38676>
- [B4] Helicone, How We Calculate Cost / Enable stream usage：<https://docs.helicone.ai/references/how-we-calculate-cost>，<https://docs.helicone.ai/faq/enable-stream-usage>
- [B5] Envoy, AI protocol manager filter（v1.40.2）：<https://www.envoyproxy.io/docs/envoy/v1.40.2/_sources/configuration/http/http_filters/ai_protocol_manager_filter.rst.txt>
- [B6] Cloudflare AI Gateway, Costs：<https://developers.cloudflare.com/ai-gateway/observability/costs/>
- [B7] Langfuse changelog 2026-11-06, See when token usage is missing：<https://langfuse.com/changelog/2026-11-06-retiring-tokenization>
- [B8] Kong, ai-proxy streaming integration spec：<https://github.com/Kong/kong/blob/58f2daa5/spec/03-plugins/38-ai-proxy/09-streaming_integration_spec.lua>
- [B9] Envoy AI Gateway PR #934, force stream_options.include_usage to true：<https://github.com/envoyproxy/ai-gateway/pull/934>
- [B10] OpenRouter, Usage Accounting：<https://openrouter.ai/docs/cookbook/administration/usage-accounting>
- [B11] LiteLLM issue #19332, Custom tokenizer with chat template：<https://github.com/BerriAI/litellm/issues/19332>
- [B12] new-api tokenkit（README 与 `tokenkit/tokenkit.go`）、`service/token_counter.go`、`relay/channel/openai/relay-openai.go`，commit `04dfcbb`：<https://github.com/QuantumNous/new-api/tree/main/tokenkit>
- [B13] new-api PR #7427, estimate usage for streams cut before terminal usage：<https://github.com/QuantumNous/new-api/pull/7427>
- [B14] new-api PR #4199, do not charge prompt tokens when stream aborts with no output：<https://github.com/QuantumNous/new-api/pull/4199>

原理：

- [C1] Hugging Face Transformers, Chat templates：<https://huggingface.co/docs/transformers/en/chat_templating>
