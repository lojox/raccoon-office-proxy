# 上游 wire 对照（与 DSH 侧 `dsh-raccoon-proxy` 技能 v4+v6 一致）

上游地址：`https://xiaohuanxiong.com/api/web/llm/v2`
- `GET  {apiBase}/model_catalog` — 模型目录（模型、上下文、思考档位）
- `POST {apiBase}/chat/completions` — 对话（SSE）

## 请求头（`server.mjs` → `buildUpstreamHeaders`）

```
Accept: application/json
Content-Type: application/json
User-Agent: AsyncOpenAI/Python 2.8.0
X-Stainless-Lang: python
X-Stainless-Package-Version: 2.8.0
X-Stainless-OS: Windows
X-Stainless-Arch: other:amd64
X-Stainless-Runtime: CPython
X-Stainless-Runtime-Version: 3.12.13
X-Stainless-Async: async:asyncio
X-Stainless-Raw-Response: true
x-stainless-retry-count: 0
x-stainless-read-timeout: 1200.0
Authorization: Bearer <access_token>
X-RACCOON-Session-ID: <按会话稳定 UUID>
X-RACCOON-Turn-ID: <每请求随机 UUID>
X-RACCOON-Title: Box-Agent
X-Client-Platform: desktop-windows-x64
X-Client-Version: v1.2.6
X-Client-OS-Version: 10.0.19045
X-Client-Channel: official
X-Org-Code: <仅当 auth.json 的 office_identity 是真实团队代码时才带>
```

**绝不发送 `X-Client-Name`**——任何取值（尤其 `@raccoon/office-desktop`）都会触发 429 + `code 200109`。
`office_identity == "personal"` 时不能带 `X-Org-Code`（否则 400 `org_not_found_error`）。

取值都来自 `config.json.upstream.wire`，改配置即可调整，不必改代码。

## 请求体（`buildUpstreamChatBody`）

```jsonc
{
  "model": "sn-sensenova-6-9-flash-p",
  "messages": [ /* 清洗后的 OpenAI 消息：role/content/name/tool_call_id/tool_calls */ ],
  "stream": true,                              // 恒为 true
  "stream_options": { "include_usage": true }, // 必带
  "temperature": 0.7,                          // 客户端给了才带
  "top_p": 1,
  "max_tokens": 8192,
  "stop": ["..."],
  "tools": [ /* 仅 type=function 且 function.name 非空 */ ],
  "tool_choice": "auto",
  "raccoon_thinking_level": "level_3"          // 仅当客户端要求思考
}
```

- 客户端 `stream: false`：代理自己把上游 SSE 聚合成一个 `chat.completion`（含 `tool_calls`、`reasoning_content`、`usage`）。
- 客户端 `stream: true`：原样透传 SSE。

## 思考档位映射（`parseThinkingIntent` → `resolveThinkingLevel`）

客户端给的思考意图按以下顺序解析：

1. `raccoon_thinking_level` 字符串 → 原样透传（显式指定）；
2. `enable_thinking === false` → 关闭，不发该字段；
3. `reasoning_effort` 字符串（`none|off|disabled` 视为关闭）；
4. `reasoning.effort`；
5. `thinking.type`（`disabled` 关闭，`enabled` 时取 `thinking.effort` 或 `medium`）。

换算到该模型 catalog 里的档位：先按标签精确匹配（minimal→Minimal、low→Low、medium→Medium、high/xhigh→High、max→Max），
匹配不到则取 catalog `display_levels` 中数字最接近的 `level_N`（并列取更大档位）。

实测：SenseNova 6.9 的 `high` → `level_3`，`max` → `level_5`。

## 会话与节流

- `deriveSessionKey`：依次尝试 `user` → `metadata.session_id` / `conversation_id` → `prompt_cache_key` → 第一条 user 消息内容指纹。
- `raccoonSessionId`：会话键经 `stableUuid` 映射为稳定 UUID，`Map` 上限 5000 条。
- `enqueueUpstream`：上游调用串行（单并发），两次调用最小间隔 `config.json.throttle.minIntervalMs`（默认 1200ms）。

## 熔断

- 命中 429 + `code 200109` → `markRestricted` 写 `state/restricted.json`，冷却 `config.json.restricted.cooldownMs`（13 小时）。
- 冷却期内 `handleChat` 直接本地返回 429（`code: 200109`），不向上游转发。
- 确认账号恢复后手工删除标记：`node scripts/verify.mjs --clear-restricted`。

## 计费倍率（billing）

上游 `model_catalog` 的每个模型带这些字段（`normalizeCatalog` 保留为内部 `billing` 对象）：

| 上游字段 | 含义 | 内部字段 |
|---|---|---|
| `billing_category` | 计费分类（`lite` / `normal`） | `billing.category` |
| `billing_multiplier` | 原价倍率 | `billing.multiplier` |
| `billing_effective_multiplier` | 实际生效倍率（含折扣） | `billing.effectiveMultiplier` |
| `billing_status` | `normal` / `discount` / `limited_free` | `billing.status` |
| `billing_status_note` | 中文备注（限时免费 / 限时折扣） | `billing.note` |
| `billing_discounts[]` | 折扣明细（name / multiplier / start_at / end_at / active） | `billing.discounts[]` |

代理 `/v1/models` 与 `/v1/models/info` 原样返回该对象；`sync-workbuddy-models.mjs` 取 `effectiveMultiplier`
（无则回退 `multiplier`）写成 WorkBuddy 的 `credits` 字段（`x0.40` 形式），在模型选择器里显示为「消耗速度 · x0.40 倍率」。

实测（2027-01-01）：SenseNova 6.9 Flash 原价 0.5、生效 0（限时免费）；GLM-5.4 原价 1、生效 1。
