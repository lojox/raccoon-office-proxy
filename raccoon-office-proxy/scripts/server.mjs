#!/usr/bin/env node
/**
 * raccoon-office-proxy
 * --------------------
 * 把小浣熊桌面端（商汤小浣熊 / Raccoon Office）的模型接口，包装成本机
 * OpenAI 兼容端点，供 WorkBuddy 的「自定义模型」使用。
 *
 * 设计要点（与 DSH 侧已验证的 v4+v6 wire 对齐）：
 *   1. 上游仍是 https://xiaohuanxiong.com/api/web/llm/v2/chat/completions；
 *   2. 请求头复刻官方桌面端 Python agent（openai 2.8.0 + httpx），
 *      并且绝不发送会触发 200109 的 X-Client-Name；
 *   3. 每个会话固定一个 X-RACCOON-Session-ID（按会话键做稳定映射），每请求新 Turn-ID；
 *   4. 思考档位只发顶层 raccoon_thinking_level，绝不发嵌套 extra_body / thinking；
 *   5. stream=true 时固定带 stream_options.include_usage；
 *   6. 上游 429 + 200109 时写本地受限标记，冷却期内直接快速失败，不重试、不轰炸上游；
 *   7. 所有上游请求单并发 + 最小间隔，避免短时频率限制。
 *
 * 对外接口：
 *   GET  /healthz                 健康检查（无需本地 Key）
 *   GET  /v1/models               模型目录（OpenAI 格式，附带 context_window 等扩展字段）
 *   POST /v1/chat/completions     OpenAI Chat Completions（stream / 非 stream 均支持）
 *
 * 依赖：Node.js >= 18（使用内置 node:http / node:https / 全局 fetch 不依赖任何三方包）。
 */

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(__filename)
// 布局兼容：旧布局（server.mjs 与 config.json 同目录）用脚本目录；
// 新布局（脚本在 scripts/ 下）时向上取一层作为技能根目录，config.json / logs / state 都在根目录。
const ROOT = fs.existsSync(path.join(SCRIPT_DIR, 'config.json')) ? SCRIPT_DIR : path.dirname(SCRIPT_DIR)

// ─────────────────────────────────────────────────────────────────────────────
// 配置与路径
// ─────────────────────────────────────────────────────────────────────────────

/** 读取 config.json；配置缺失直接退出，避免带着半截配置运行。 */
function loadConfig() {
  const raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')
  return JSON.parse(raw)
}

const CONFIG = loadConfig()
const PATHS = {
  logs: path.join(ROOT, 'logs'),
  state: path.join(ROOT, 'state'),
  pid: path.join(ROOT, 'state', 'server.pid'),
  restricted: path.join(ROOT, 'state', 'restricted.json'),
  catalogCache: path.join(ROOT, 'state', 'catalog-cache.json'),
  logFile: path.join(ROOT, 'logs', 'proxy.log'),
}
for (const dir of [PATHS.logs, PATHS.state]) fs.mkdirSync(dir, { recursive: true })

// ─────────────────────────────────────────────────────────────────────────────
// 日志
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 追加一行结构化日志到 logs/proxy.log，同时打印到 stdout。
 * @param {'info'|'warn'|'error'} level 日志级别
 * @param {string} message 日志正文（禁止包含 token / apiKey / 消息正文）
 * @param {Record<string, unknown>} [meta] 附加字段
 */
function log(level, message, meta) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...(meta ? { meta } : {}) })
  try {
    fs.appendFileSync(PATHS.logFile, line + '\n', 'utf8')
  } catch {
    /* 日志写失败不影响主流程 */
  }
  console.log(line)
}

// ─────────────────────────────────────────────────────────────────────────────
// 工具函数
// ─────────────────────────────────────────────────────────────────────────────

/** 等待指定毫秒。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 基于 sha256 生成稳定的 UUID（v4 形态），用于 X-RACCOON-Session-ID。 */
function stableUuid(seed) {
  const h = crypto.createHash('sha256').update(String(seed)).digest()
  h[6] = (h[6] & 0x0f) | 0x40
  h[8] = (h[8] & 0x3f) | 0x80
  const hex = h.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 判断字符串是否非空。 */
const hasText = (v) => typeof v === 'string' && v.trim().length > 0

// ─────────────────────────────────────────────────────────────────────────────
// 小浣熊登录态（每次请求读取，桌面端重新登录后自动生效）
// ─────────────────────────────────────────────────────────────────────────────

let authCache = { mtimeMs: -1, value: null }

/**
 * 读取 ~/.office-raccoon/agent/config/auth.json 的 access_token 与 office_identity。
 * @returns {{ok: true, token: string, orgCode: string, expiresAt: number|null} | {ok: false, code: string, message: string}}
 */
function readAuth() {
  const file = CONFIG.upstream.authFile
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return {
      ok: false,
      code: 'AUTH_MISSING',
      message: `未找到小浣熊桌面端登录态文件（${file}）。请先打开小浣熊桌面端并登录，再用 verify.mjs 确认。`,
    }
  }
  if (stat.mtimeMs !== authCache.mtimeMs) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const token = hasText(parsed.access_token) ? parsed.access_token.trim() : ''
      // 桌面端把个人账号写成 office_identity="personal"，这不是团队代码；
      // 上游收到 X-Org-Code: personal 会返回 400 org_not_found_error。
      // 因此仅对真正的团队/组织代码发送 X-Org-Code（个人账号不发该头，与官方 wire 一致）。
      const rawIdentity = hasText(parsed.office_identity) ? parsed.office_identity.trim() : ''
      const orgCode = rawIdentity.toLowerCase() === 'personal' ? '' : rawIdentity
      let expiresAt = null
      const parts = token.split('.')
      if (parts.length === 3) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
          if (typeof payload.exp === 'number') expiresAt = payload.exp * 1000
        } catch {
          /* exp 解析失败不致命 */
        }
      }
      authCache = { mtimeMs: stat.mtimeMs, value: { token, orgCode, expiresAt } }
    } catch (error) {
      return { ok: false, code: 'AUTH_UNREADABLE', message: `小浣熊登录态读取失败：${error.message}` }
    }
  }
  const value = authCache.value
  if (!value || !value.token) {
    return { ok: false, code: 'AUTH_EMPTY', message: '小浣熊登录态为空，请在小浣熊桌面端重新登录。' }
  }
  if (value.expiresAt && value.expiresAt - 60_000 < Date.now()) {
    return { ok: false, code: 'AUTH_EXPIRED', message: '小浣熊登录态已过期，请打开小浣熊桌面端重新登录。' }
  }
  return { ok: true, ...value }
}

// ─────────────────────────────────────────────────────────────────────────────
// 账号受限（200109）本地熔断
// ─────────────────────────────────────────────────────────────────────────────

/** 读取受限标记；过期则自动清除。 */
function readRestriction() {
  try {
    const data = JSON.parse(fs.readFileSync(PATHS.restricted, 'utf8'))
    if (typeof data.until === 'number' && data.until > Date.now()) return data
    fs.rmSync(PATHS.restricted, { force: true })
    return null
  } catch {
    return null
  }
}

/** 上游确认 200109 后写入受限标记。 */
function markRestricted(detail) {
  const record = {
    detectedAt: new Date().toISOString(),
    until: Date.now() + CONFIG.restricted.cooldownMs,
    cooldownMs: CONFIG.restricted.cooldownMs,
    detail: detail ? String(detail).slice(0, 300) : '',
  }
  fs.writeFileSync(PATHS.restricted, JSON.stringify(record, null, 2), 'utf8')
  log('error', 'upstream account restricted (200109); local circuit opened', { until: new Date(record.until).toISOString() })
}

// ─────────────────────────────────────────────────────────────────────────────
// 模型目录（model_catalog）与思考档位
// ─────────────────────────────────────────────────────────────────────────────

let catalogCache = null // { at: number, models: NormalizedModel[] }

/**
 * 归一化 catalog 条目。
 * @typedef {object} NormalizedModel
 * @property {string} id
 * @property {string} displayDescription
 * @property {boolean} visible
 * @property {number|null} contextWindow
 * @property {number|null} maxTokens
 * @property {string[]} tags
 * @property {{supported: boolean, canDisable: boolean, defaultLevel: string|null, levels: {value: string, label: string}[]}} thinking
 * @property {{category: string, multiplier: number|null, effectiveMultiplier: number|null, status: string, note: string, discounts: {name: string, multiplier: number|null, startAt: string|null, endAt: string|null, active: boolean}[]}} billing
 */

/** 把上游 model_catalog 响应转换为内部模型数组。 */
function normalizeCatalog(payload) {
  const categories = payload?.data?.categories ?? []
  const models = []
  for (const category of categories) {
    for (const item of category?.models ?? []) {
      if (!hasText(item?.name)) continue
      const params = item.params ?? {}
      const thinking = params.raccoon_thinking ?? {}
      models.push({
        id: item.name,
        displayDescription: item.display_description ?? item.description ?? '',
        visible: item.visible !== false,
        contextWindow: typeof params.context_window === 'number' ? params.context_window : null,
        maxTokens: typeof params.max_tokens === 'number' ? params.max_tokens : null,
        tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string') : [],
        thinking: {
          supported: thinking.supported === true,
          canDisable: thinking.can_disable === true,
          defaultLevel: typeof thinking.default_level === 'string' ? thinking.default_level : null,
          levels: Array.isArray(thinking.display_levels)
            ? thinking.display_levels
                .filter((l) => hasText(l?.value))
                .map((l) => ({ value: l.value, label: hasText(l.label) ? l.label : String(l.value) }))
            : [],
        },
        billing: {
          category: hasText(item.billing_category) ? item.billing_category : '',
          multiplier: typeof item.billing_multiplier === 'number' ? item.billing_multiplier : null,
          effectiveMultiplier: typeof item.billing_effective_multiplier === 'number' ? item.billing_effective_multiplier : null,
          status: hasText(item.billing_status) ? item.billing_status : '',
          note: hasText(item.billing_status_note) ? item.billing_status_note : '',
          discounts: Array.isArray(item.billing_discounts)
            ? item.billing_discounts.map((d) => ({
                name: hasText(d?.name) ? d.name : '',
                multiplier: typeof d?.multiplier === 'number' ? d.multiplier : null,
                startAt: hasText(d?.start_at) ? d.start_at : null,
                endAt: hasText(d?.end_at) ? d.end_at : null,
                active: d?.active === true,
              }))
            : [],
        },
      })
    }
  }
  return models
}

/** 读取磁盘缓存（进程重启后先用旧目录兜底）。 */
function loadCatalogDisk() {
  try {
    const data = JSON.parse(fs.readFileSync(PATHS.catalogCache, 'utf8'))
    if (Array.isArray(data.models)) return { at: Number(data.at) || 0, models: data.models }
  } catch {
    /* ignore */
  }
  return null
}

/** 启动时载入磁盘缓存。 */
catalogCache = loadCatalogDisk()

/**
 * 以极简 GET 向上游拉取 model_catalog。
 * @returns {Promise<NormalizedModel[]>}
 */
function fetchCatalogRaw() {
  return new Promise((resolve, reject) => {
    const auth = readAuth()
    if (!auth.ok) return reject(Object.assign(new Error(auth.message), { code: auth.code }))
    const base = CONFIG.upstream.apiBase.replace(/\/+$/, '')
    const url = new URL(`${base}/model_catalog`)
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${auth.token}`,
          'User-Agent': CONFIG.upstream.wire.userAgent,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if (res.statusCode !== 200) {
            return reject(Object.assign(new Error(`model_catalog HTTP ${res.statusCode}`), { status: res.statusCode, body: text.slice(0, 500) }))
          }
          try {
            resolve(normalizeCatalog(JSON.parse(text)))
          } catch (error) {
            reject(new Error(`model_catalog 解析失败: ${error.message}`))
          }
        })
      },
    )
    req.setTimeout(30_000, () => req.destroy(new Error('model_catalog timeout')))
    req.on('error', reject)
    req.end()
  })
}

/**
 * 获取模型目录（带内存缓存 + 磁盘缓存）。
 * @param {boolean} [force] 强制刷新
 * @returns {Promise<NormalizedModel[]>}
 */
async function getCatalog(force = false) {
  const ttl = CONFIG.catalog.cacheTtlMs
  if (!force && catalogCache && Date.now() - catalogCache.at < ttl) return catalogCache.models
  try {
    const models = await fetchCatalogRaw()
    catalogCache = { at: Date.now(), models }
    fs.writeFileSync(PATHS.catalogCache, JSON.stringify(catalogCache, null, 2), 'utf8')
    return models
  } catch (error) {
    if (catalogCache?.models?.length) {
      log('warn', 'model_catalog refresh failed; using cached catalog', { error: error.message })
      return catalogCache.models
    }
    throw error
  }
}

// 思考档位语义映射：WorkBuddy / OpenAI 的 reasoning_effort → 小浣熊 level_N。
const EFFORT_LABEL = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'High', max: 'Max' }
const EFFORT_RANK = { minimal: 1, low: 2, medium: 3, high: 4, xhigh: 4, max: 5 }

/**
 * 从客户端请求体中解析思考档位意图。
 * @param {any} body 客户端 JSON 请求体
 * @returns {{explicitLevel?: string, effort?: string, off?: boolean}}
 */
function parseThinkingIntent(body) {
  if (hasText(body.raccoon_thinking_level)) return { explicitLevel: body.raccoon_thinking_level.trim() }
  if (body.enable_thinking === false) return { off: true }
  if (typeof body.reasoning_effort === 'string') {
    const e = body.reasoning_effort.trim().toLowerCase()
    if (['none', 'off', 'disabled'].includes(e)) return { off: true }
    if (e) return { effort: e }
  }
  if (body.reasoning && typeof body.reasoning === 'object' && typeof body.reasoning.effort === 'string') {
    const e = body.reasoning.effort.trim().toLowerCase()
    if (['none', 'off', 'disabled'].includes(e)) return { off: true }
    if (e) return { effort: e }
  }
  if (body.thinking && typeof body.thinking === 'object') {
    if (body.thinking.type === 'disabled') return { off: true }
    if (body.thinking.type === 'enabled') {
      const e = typeof body.thinking.effort === 'string' ? body.thinking.effort.trim().toLowerCase() : 'medium'
      return { effort: e || 'medium' }
    }
  }
  return {}
}

/**
 * 把意图换算成官方顶层字段 raccoon_thinking_level 的取值。
 * 规则（与官方 wire 一致）：
 *   - 关闭 / 未指定 → 不发送该字段（可关闭模型服务端默认 off；不可关闭模型默认 level_1）；
 *   - 开启 → 映射到该模型 catalog 里存在的最近档位。
 * @param {NormalizedModel | undefined} model
 * @param {ReturnType<typeof parseThinkingIntent>} intent
 * @returns {string | undefined}
 */
function resolveThinkingLevel(model, intent) {
  if (intent.explicitLevel) return intent.explicitLevel
  if (intent.off) return undefined
  if (!intent.effort) return undefined
  const levels = model?.thinking?.levels ?? []
  if (!model?.thinking?.supported || levels.length === 0) return undefined
  const wantLabel = EFFORT_LABEL[intent.effort]
  if (wantLabel) {
    const exact = levels.find((l) => String(l.label).toLowerCase() === wantLabel.toLowerCase())
    if (exact) return exact.value
  }
  const wantRank = EFFORT_RANK[intent.effort] ?? 3
  let best = null
  for (const level of levels) {
    const m = /(\d+)/.exec(level.value)
    if (!m) continue
    const rank = Number(m[1])
    const d = Math.abs(rank - wantRank)
    if (!best || d < best.d || (d === best.d && rank > best.rank)) best = { value: level.value, d, rank }
  }
  return best ? best.value : levels[0].value
}

// ─────────────────────────────────────────────────────────────────────────────
// 请求转换
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 清洗单条消息：只保留 OpenAI 标准字段，去掉 WorkBuddy / 其他客户端附加的私有字段。
 * @param {any} m
 */
function cleanMessage(m) {
  if (!m || typeof m !== 'object') return null
  const out = { role: m.role }
  if (m.content !== undefined) out.content = m.content
  else out.content = null
  if (hasText(m.name)) out.name = m.name
  if (hasText(m.tool_call_id)) out.tool_call_id = m.tool_call_id
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
    out.tool_calls = m.tool_calls
      .filter((tc) => tc && tc.function && hasText(tc.function.name))
      .map((tc) => ({
        id: hasText(tc.id) ? tc.id : `call_${crypto.randomBytes(6).toString('hex')}`,
        type: 'function',
        function: {
          name: tc.function.name,
          arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {}),
        },
      }))
  }
  return out
}

/** 清洗工具声明。 */
function cleanTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const t of tools) {
    if (!t || t.type !== 'function' || !t.function || !hasText(t.function.name)) continue
    const fn = { name: t.function.name }
    if (hasText(t.function.description)) fn.description = t.function.description
    if (t.function.parameters && typeof t.function.parameters === 'object') fn.parameters = t.function.parameters
    out.push({ type: 'function', function: fn })
  }
  return out
}

/** 从请求体推导稳定的会话键（用于 X-RACCOON-Session-ID 映射）。 */
function deriveSessionKey(body) {
  if (hasText(body.user)) return `user:${body.user}`
  const meta = body.metadata
  if (meta && typeof meta === 'object') {
    for (const k of ['session_id', 'sessionId', 'conversation_id', 'conversationId']) {
      if (hasText(meta[k])) return `meta:${meta[k]}`
    }
  }
  if (hasText(body.prompt_cache_key)) return `pck:${body.prompt_cache_key}`
  // 回退：用第一条 user 消息的内容指纹作为会话键（同一会话多轮稳定）
  const msgs = Array.isArray(body.messages) ? body.messages : []
  const firstUser = msgs.find((m) => m && m.role === 'user')
  if (firstUser) {
    let content = firstUser.content
    if (Array.isArray(content)) {
      content = content
        .map((part) => (typeof part === 'string' ? part : part?.text ?? part?.type ?? ''))
        .join('\n')
    }
    if (hasText(String(content))) return `first-user:${String(content).slice(0, 4000)}`
  }
  return null
}

/** 进程级兜底会话 UUID（没有任何会话键时使用）。 */
const FALLBACK_SESSION_ID = crypto.randomUUID()
/** 会话键 → 稳定 UUID 的映射表。 */
const sessionIdMap = new Map()

/** 取该会话对应的稳定 X-RACCOON-Session-ID。 */
function raccoonSessionId(sessionKey) {
  if (!hasText(sessionKey)) return FALLBACK_SESSION_ID
  let mapped = sessionIdMap.get(sessionKey)
  if (!mapped) {
    mapped = stableUuid(sessionKey)
    sessionIdMap.set(sessionKey, mapped)
    if (sessionIdMap.size > 5000) {
      // 防止长期运行无限增长，丢弃最早一批
      const firstKey = sessionIdMap.keys().next().value
      sessionIdMap.delete(firstKey)
    }
  }
  return mapped
}

/**
 * 构造上游请求头（官方桌面端 Python agent wire 的 v4+v6 形态）。
 * 注意：绝不发送 X-Client-Name。
 */
function buildUpstreamHeaders(auth, sessionId) {
  const wire = CONFIG.upstream.wire
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': wire.userAgent,
    'X-Stainless-Lang': wire.stainlessLang,
    'X-Stainless-Package-Version': wire.stainlessPackageVersion,
    'X-Stainless-OS': wire.stainlessOs,
    'X-Stainless-Arch': wire.stainlessArch,
    'X-Stainless-Runtime': wire.stainlessRuntime,
    'X-Stainless-Runtime-Version': wire.stainlessRuntimeVersion,
    Authorization: `Bearer ${auth.token}`,
    'X-Stainless-Async': wire.stainlessAsync,
    'X-RACCOON-Session-ID': sessionId,
    'X-RACCOON-Turn-ID': crypto.randomUUID(),
    'X-RACCOON-Title': wire.title,
    'X-Client-Platform': wire.clientPlatform,
    'X-Client-Version': wire.clientVersion,
    'X-Client-OS-Version': wire.clientOsVersion,
    'X-Client-Channel': wire.clientChannel,
    'X-Stainless-Raw-Response': wire.stainlessRawResponse,
    'x-stainless-retry-count': wire.stainlessRetryCount,
    'x-stainless-read-timeout': wire.stainlessReadTimeout,
  }
  if (hasText(auth.orgCode)) headers['X-Org-Code'] = auth.orgCode
  return headers
}

/**
 * 构造上游请求体。
 * @param {any} body 客户端请求体
 * @param {NormalizedModel | undefined} modelInfo
 */
function buildUpstreamChatBody(body, modelInfo) {
  const intent = parseThinkingIntent(body)
  const thinkingLevel = resolveThinkingLevel(modelInfo, intent)
  const messages = (Array.isArray(body.messages) ? body.messages : []).map(cleanMessage).filter(Boolean)
  const tools = cleanTools(body.tools)

  let maxTokens
  if (Number.isFinite(body.max_tokens)) maxTokens = Math.floor(body.max_tokens)
  else if (Number.isFinite(body.max_completion_tokens)) maxTokens = Math.floor(body.max_completion_tokens)

  const upstream = {
    model: body.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (Number.isFinite(body.temperature)) upstream.temperature = body.temperature
  if (Number.isFinite(body.top_p)) upstream.top_p = body.top_p
  if (maxTokens !== undefined) upstream.max_tokens = maxTokens
  if (body.stop !== undefined && body.stop !== null) upstream.stop = body.stop
  if (tools.length > 0) {
    upstream.tools = tools
    if (body.tool_choice !== undefined && body.tool_choice !== null) upstream.tool_choice = body.tool_choice
  }
  if (thinkingLevel) upstream.raccoon_thinking_level = thinkingLevel
  return { upstream, thinkingLevel, intent }
}

// ─────────────────────────────────────────────────────────────────────────────
// 并发 / 间隔节流（单并发 + 最小间隔）
// ─────────────────────────────────────────────────────────────────────────────

let queueTail = Promise.resolve()
let lastDispatchAt = 0

/**
 * 把上游调用排进串行队列，并保证两次调用之间至少间隔 minIntervalMs。
 * 队列是单并发的：一个 task 不 settle，后面的请求就全部排队不动。
 * 因此这里给每个 task 套一层兜底看门狗，任何上游异常都不允许把队列永久锁死。
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueueUpstream(task) {
  const queueMaxMs = CONFIG.timeouts?.queueMaxMs ?? 900_000
  const run = async () => {
    const wait = Math.max(0, lastDispatchAt + CONFIG.throttle.minIntervalMs - Date.now())
    if (wait > 0) await sleep(wait)
    lastDispatchAt = Date.now()
    const taskPromise = task()
    taskPromise.catch(() => undefined)
    let timer
    const watchdog = new Promise((resolve) => {
      timer = setTimeout(() => {
        log('warn', 'upstream task watchdog fired', { maxMs: queueMaxMs })
        resolve()
      }, queueMaxMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([taskPromise, watchdog])
    } finally {
      clearTimeout(timer)
    }
  }
  const result = queueTail.then(run, run)
  queueTail = result.catch(() => undefined)
  return result
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP 辅助
// ─────────────────────────────────────────────────────────────────────────────

/** 发送 JSON 响应。 */
function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

/** 读取客户端请求体（限制最大 128MB）。 */
function readBody(req, maxBytes = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** OpenAI 风格错误响应。 */
function sendOpenAiError(res, status, message, { type = 'invalid_request_error', code = null, extraHeaders } = {}) {
  sendJson(res, status, { error: { message, type, ...(code !== null ? { code } : {}) } }, extraHeaders)
}

/** 校验本地访问 Key。 */
function isAuthorized(req) {
  const header = req.headers['authorization'] || ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) return false
  const expected = CONFIG.localKey
  if (token.length !== expected.length) return false
  return crypto.timingSafeEqual(Buffer.from(token, 'utf8'), Buffer.from(expected, 'utf8'))
}

// ─────────────────────────────────────────────────────────────────────────────
// /v1/models
// ─────────────────────────────────────────────────────────────────────────────

async function handleModels(req, res) {
  if (!isAuthorized(req)) {
    return sendOpenAiError(res, 401, '本地代理 Key 无效（请检查 models.json 中该模型的 apiKey）。', { type: 'authentication_error' })
  }
  let models
  try {
    models = await getCatalog(false)
  } catch (error) {
    return sendOpenAiError(res, 502, `无法获取小浣熊模型目录：${error.message}`, { type: 'api_error' })
  }
  const excluded = new Set(CONFIG.excludeModels ?? [])
  const data = models
    .filter((m) => m.visible && !excluded.has(m.id))
    .map((m) => ({
      id: m.id,
      object: 'model',
      created: 0,
      owned_by: 'raccoon-office',
      display_description: m.displayDescription,
      context_window: m.contextWindow,
      max_tokens: m.maxTokens,
      tags: m.tags,
      thinking: m.thinking,
      billing: m.billing,
    }))
  sendJson(res, 200, { object: 'list', data })
}

// ─────────────────────────────────────────────────────────────────────────────
// /v1/chat/completions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 解析 SSE 流并聚合为单个 chat.completion 响应（客户端 stream=false 时使用）。
 * @param {string} text 上游 SSE 原文
 * @param {{id?: string, model?: string}} fallback
 */
function aggregateSseToCompletion(text, fallback) {
  let id = fallback.id || `chatcmpl-${crypto.randomBytes(8).toString('hex')}`
  let model = fallback.model || ''
  let created = Math.floor(Date.now() / 1000)
  let content = ''
  let reasoning = ''
  let finishReason = null
  let usage = null
  /** @type {Map<number, any>} */
  const toolCalls = new Map()

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      continue
    }
    if (chunk.id) id = chunk.id
    if (chunk.model) model = chunk.model
    if (typeof chunk.created === 'number') created = chunk.created
    if (chunk.usage) usage = chunk.usage
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string') content += delta.content
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
    else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = typeof tc.index === 'number' ? tc.index : toolCalls.size
        let acc = toolCalls.get(index)
        if (!acc) {
          acc = { id: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`, type: 'function', function: { name: '', arguments: '' } }
          toolCalls.set(index, acc)
        }
        if (hasText(tc.id)) acc.id = tc.id
        if (tc.function?.name) acc.function.name += tc.function.name
        if (typeof tc.function?.arguments === 'string') acc.function.arguments += tc.function.arguments
      }
    }
  }

  const message = { role: 'assistant', content: content.length > 0 ? content : null }
  if (reasoning.length > 0) message.reasoning_content = reasoning
  if (toolCalls.size > 0) message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)

  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason || (toolCalls.size > 0 ? 'tool_calls' : 'stop') }],
    ...(usage ? { usage } : {}),
  }
}

async function handleChat(req, res) {
  if (!isAuthorized(req)) {
    return sendOpenAiError(res, 401, '本地代理 Key 无效（请检查 models.json 中该模型的 apiKey）。', { type: 'authentication_error' })
  }

  let body
  try {
    const raw = await readBody(req)
    body = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    return sendOpenAiError(res, 400, `请求体不是合法 JSON：${error.message}`)
  }
  if (!body || typeof body !== 'object' || !hasText(body.model) || !Array.isArray(body.messages)) {
    return sendOpenAiError(res, 400, '缺少必填字段 model 或 messages。')
  }

  // 1) 本地熔断：账号处于 200109 受限期时快速失败，绝不再打上游
  const restriction = readRestriction()
  if (restriction) {
    log('warn', 'request blocked by local restriction circuit', { model: body.model, until: new Date(restriction.until).toISOString() })
    return sendOpenAiError(res, 429, `小浣熊账号处于临时限制期（200109），本地熔断至 ${new Date(restriction.until).toLocaleString('zh-CN')}，期间不向上游转发。`, {
      type: 'rate_limit_error',
      code: 200109,
    })
  }

  // 2) 登录态
  const auth = readAuth()
  if (!auth.ok) {
    log('warn', 'upstream auth unavailable', { code: auth.code })
    return sendOpenAiError(res, 401, auth.message, { type: 'authentication_error', code: auth.code })
  }

  // 3) 模型目录（用于思考档位映射与模型校验）
  let catalog = []
  try {
    catalog = await getCatalog(false)
  } catch (error) {
    log('warn', 'catalog unavailable while handling chat', { error: error.message })
  }
  const catalogIds = new Set(catalog.map((m) => m.id))
  const modelInfo = catalog.find((m) => m.id === body.model)
  if (catalogIds.size > 0 && !catalogIds.has(body.model)) {
    return sendOpenAiError(res, 404, `未知的小浣熊模型：${body.model}。请调用 /v1/models 查看可用列表。`, { code: 'model_not_found' })
  }

  const { upstream, thinkingLevel, intent } = buildUpstreamChatBody(body, modelInfo)
  const sessionKey = deriveSessionKey(body)
  const sessionId = raccoonSessionId(sessionKey)
  const headers = buildUpstreamHeaders(auth, sessionId)
  const payload = JSON.stringify(upstream)
  headers['Content-Length'] = String(Buffer.byteLength(payload))

  if (CONFIG.debugLogBodyKeys) {
    log('info', 'chat request accepted', {
      model: body.model,
      clientStream: body.stream !== false,
      thinking: { intent, thinkingLevel: thinkingLevel ?? null },
      tools: Array.isArray(upstream.tools) ? upstream.tools.length : 0,
      messages: upstream.messages.length,
      bodyKeys: Object.keys(body),
    })
  }

  const base = CONFIG.upstream.apiBase.replace(/\/+$/, '')
  const target = new URL(`${base}/chat/completions`)
  const startedAt = Date.now()

  let upstreamReq
  let clientClosed = false
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true
      // 必须带 error 参数：不带 error 的 destroy() 不一定触发 'error'，
      // 曾经导致队列里的 promise 永久悬挂
      upstreamReq?.destroy(Object.assign(new Error('client closed'), { code: 'CLIENT_CLOSED' }))
    }
  })

  try {
    await enqueueUpstream(
      () =>
        new Promise((resolve) => {
          // 所有结束路径都必须走到 finish()：队列是单并发的，promise 不 settle 会锁死后续所有请求
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            resolve()
          }

          if (clientClosed) return finish()

          const firstByteMs = CONFIG.timeouts?.firstByteMs ?? 120_000
          const idleMs = CONFIG.timeouts?.idleMs ?? 180_000

          upstreamReq = https.request(
            {
              hostname: target.hostname,
              port: target.port || 443,
              path: target.pathname + target.search,
              method: 'POST',
              headers,
            },
            (upRes) => {
              const status = upRes.statusCode ?? 502
              const contentType = String(upRes.headers['content-type'] || '')
              const isSse = contentType.includes('text/event-stream')

              // 响应头已到：首包超时作废，改为空闲超时（有数据流动即自动重置）
              upRes.setTimeout(idleMs, () => {
                log('warn', 'upstream idle timeout', { model: body.model, ms: idleMs })
                upRes.destroy(Object.assign(new Error('upstream idle timeout'), { code: 'UPSTREAM_IDLE_TIMEOUT' }))
              })

              if (status >= 200 && status < 300) {
                if (clientClosed) {
                  upRes.resume()
                  return finish()
                }
                if (body.stream === false) {
                  // 客户端要非流式：把上游 SSE 聚合后一次性返回
                  const chunks = []
                  upRes.on('data', (c) => chunks.push(c))
                  upRes.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8')
                    try {
                      let json
                      if (isSse || text.trimStart().startsWith('data:')) {
                        json = aggregateSseToCompletion(text, { model: body.model })
                      } else {
                        json = JSON.parse(text)
                      }
                      sendJson(res, 200, json)
                    } catch (error) {
                      sendOpenAiError(res, 502, `上游响应解析失败：${error.message}`, { type: 'api_error' })
                    }
                    log('info', 'chat completed (aggregated)', { model: body.model, status, ms: Date.now() - startedAt })
                    finish()
                  })
                  upRes.on('error', () => finish())
                  upRes.on('aborted', () => {
                    if (!res.headersSent) sendOpenAiError(res, 502, '上游连接中断（未收到完整响应）。', { type: 'api_error' })
                    finish()
                  })
                  upRes.on('close', () => finish())
                  return
                }
                // 流式：原样透传 SSE
                res.writeHead(200, {
                  'Content-Type': contentType || 'text/event-stream; charset=utf-8',
                  'Cache-Control': 'no-cache, no-transform',
                  Connection: 'keep-alive',
                  'X-Accel-Buffering': 'no',
                })
                res.flushHeaders?.()
                res.on('finish', () => {
                  log('info', 'chat stream finished', { model: body.model, status, ms: Date.now() - startedAt })
                })
                upRes.pipe(res)
                upRes.on('error', () => {
                  try {
                    res.destroy()
                  } catch {}
                  finish()
                })
                upRes.on('aborted', () => {
                  try {
                    res.destroy()
                  } catch {}
                  finish()
                })
                upRes.on('close', () => finish())
                upRes.on('end', () => finish())
                return
              }

              // 非 2xx：读取错误体并分类
              const errChunks = []
              let errSize = 0
              upRes.on('data', (c) => {
                if (errSize < 1024 * 1024) {
                  errChunks.push(c)
                  errSize += c.length
                }
              })
              upRes.on('end', () => {
                const errText = Buffer.concat(errChunks).toString('utf8')
                const isRestricted = /"code"\s*:\s*200109\b/.test(errText) || errText.includes('200109')
                if (isRestricted) {
                  markRestricted(errText.slice(0, 300))
                  sendOpenAiError(res, 429, '小浣熊账号触发 200109 临时限制（非官方客户端指纹/异常调用判定）。已开启本地熔断，冷却期内不再请求上游；请等待账号自动恢复。', {
                    type: 'rate_limit_error',
                    code: 200109,
                  })
                } else if (status === 401 || status === 403) {
                  sendOpenAiError(res, status, '小浣熊登录态无效或已过期，请打开小浣熊桌面端重新登录后重试。', {
                    type: 'authentication_error',
                    code: status,
                  })
                } else if (status === 429) {
                  const retryAfter = upRes.headers['retry-after']
                  const detail = safeErrorDetail(errText)
                  sendOpenAiError(res, 429, `小浣熊上游限流（429）${detail ? `：${detail}` : ''}`, {
                    type: 'rate_limit_error',
                    code: 429,
                    extraHeaders: retryAfter ? { 'Retry-After': String(retryAfter) } : undefined,
                  })
                } else {
                  const detail = safeErrorDetail(errText)
                  sendOpenAiError(res, status >= 400 && status < 600 ? status : 502, `小浣熊上游错误（HTTP ${status}）${detail ? `：${detail}` : ''}`, {
                    type: 'api_error',
                    code: status,
                  })
                }
                log(status === 401 || status === 403 ? 'warn' : 'error', 'upstream error response', {
                  model: body.model,
                  status,
                  restricted200109: isRestricted,
                  ms: Date.now() - startedAt,
                  detail: safeErrorDetail(errText),
                })
                finish()
              })
              upRes.on('error', () => finish())
              upRes.on('aborted', () => {
                if (!res.headersSent) sendOpenAiError(res, 502, '上游连接中断（未收到完整响应）。', { type: 'api_error' })
                finish()
              })
              upRes.on('close', () => finish())
            },
          )
          upstreamReq.setTimeout(firstByteMs, () => {
            // 连接/首包阶段：超时即销毁，绝不空转
            log('warn', 'upstream first-byte timeout', { model: body.model, ms: firstByteMs })
            upstreamReq.destroy(Object.assign(new Error('upstream first-byte timeout'), { code: 'UPSTREAM_FIRST_BYTE_TIMEOUT' }))
          })
          upstreamReq.on('error', (error) => {
            log('error', 'upstream transport error', { model: body.model, error: error.message, ms: Date.now() - startedAt })
            if (!res.headersSent) {
              sendOpenAiError(res, 502, `无法连接小浣熊上游：${error.message}`, { type: 'api_error' })
            } else {
              try {
                res.destroy()
              } catch {}
            }
            finish()
          })
          upstreamReq.on('close', () => finish())
          upstreamReq.end(payload)
        }),
    )
  } catch (error) {
    log('error', 'unhandled chat handler error', { error: error.message })
    if (!res.headersSent) sendOpenAiError(res, 500, `代理内部错误：${error.message}`, { type: 'api_error', code: 'proxy_internal' })
    else {
      try {
        res.destroy()
      } catch {}
    }
  }
}

/** 从上游错误体里安全提取简短说明（不外泄、不超长）。 */
function safeErrorDetail(text) {
  if (!hasText(text)) return ''
  try {
    const j = JSON.parse(text)
    const msg = j?.error?.message ?? j?.message ?? j?.msg
    if (hasText(msg)) return String(msg).slice(0, 200)
  } catch {
    /* 非 JSON，直接截断 */
  }
  return text.replace(/\s+/g, ' ').slice(0, 200)
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP 服务入口
// ─────────────────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const restriction = readRestriction()
      const auth = readAuth()
      let modelCount = catalogCache?.models?.filter((m) => m.visible).length ?? null
      return sendJson(res, 200, {
        ok: true,
        service: 'raccoon-office-proxy',
        pid: process.pid,
        upstream: CONFIG.upstream.apiBase,
        auth: auth.ok ? { ok: true, expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : null } : { ok: false, code: auth.code },
        restricted: restriction ? { until: new Date(restriction.until).toISOString(), detectedAt: restriction.detectedAt } : null,
        visibleModels: modelCount,
      })
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return await handleModels(req, res)
    }
    if (url.pathname === '/v1/models/info') {
      if (!isAuthorized(req)) return sendOpenAiError(res, 401, '本地代理 Key 无效。', { type: 'authentication_error' })
      const force = url.searchParams.get('refresh') === '1'
      let models
      try {
        models = await getCatalog(force)
      } catch (error) {
        return sendOpenAiError(res, 502, `无法获取小浣熊模型目录：${error.message}`, { type: 'api_error' })
      }
      return sendJson(res, 200, { models })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      return await handleChat(req, res)
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    return sendOpenAiError(res, 404, `未实现的接口：${req.method} ${url.pathname}`)
  } catch (error) {
    log('error', 'top-level handler error', { error: error?.stack || String(error) })
    if (!res.headersSent) sendOpenAiError(res, 500, `代理内部错误：${error.message}`, { type: 'api_error' })
    else {
      try {
        res.destroy()
      } catch {}
    }
  }
})

// 长连接参数：SSE 需要关闭默认 5s keepAliveTimeout 干扰
server.keepAliveTimeout = 0
server.headersTimeout = 0
server.requestTimeout = 0

server.listen(CONFIG.port, CONFIG.host, () => {
  fs.writeFileSync(PATHS.pid, String(process.pid), 'utf8')
  log('info', 'raccoon-office-proxy started', { host: CONFIG.host, port: CONFIG.port, pid: process.pid, upstream: CONFIG.upstream.apiBase })
})

server.on('error', (error) => {
  log('error', 'server error', { error: error.message, code: error.code })
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${CONFIG.port} 已被占用，代理未启动。`)
  }
  process.exit(1)
})

// 优雅退出：清理 pid 文件
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log('info', 'raccoon-office-proxy stopping', { signal })
    try {
      fs.rmSync(PATHS.pid, { force: true })
    } catch {}
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1500).unref()
  })
}
