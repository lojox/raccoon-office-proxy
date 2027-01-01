#!/usr/bin/env node
/**
 * verify.mjs — raccoon-office-proxy 自检脚本
 *
 * 默认模式（不发上游请求）：
 *   node verify.mjs
 *     1) GET /healthz 检查进程、登录态、受限状态
 *     2) 带本地 Key 请求 /v1/models，统计可见模型
 *     3) 读取 ~/.workbuddy/models.json，核对应登记的小浣熊模型是否齐全
 *
 * 单发实测（会真实调用一次小浣熊上游，慎重使用）：
 *   node verify.mjs --chat [--model sn-sensenova-6-9-flash-p] [--prompt "用一句话回答：1+1=?"]
 *     只发 1 个请求，不重试；命中 200109 立即退出（退出码 2）。
 *
 * 清除受限熔断标记（确认账号已恢复后手工执行）：
 *   node verify.mjs --clear-restricted
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
// 与 server.mjs 相同的布局兼容：config.json 在脚本同目录用脚本目录，否则取上一层（scripts/ 布局）。
const ROOT = fs.existsSync(path.join(SCRIPT_DIR, 'config.json')) ? SCRIPT_DIR : path.dirname(SCRIPT_DIR)
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))
const BASE = `http://${CONFIG.host}:${CONFIG.port}`
const argv = process.argv.slice(2)
const argValue = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const modelsFile = path.join(os.homedir(), '.workbuddy', 'models.json')
let failures = 0
const ok = (msg) => console.log(`  [OK] ${msg}`)
const bad = (msg) => {
  failures += 1
  console.log(`  [FAIL] ${msg}`)
}

async function clearRestricted() {
  const file = path.join(ROOT, 'state', 'restricted.json')
  if (fs.existsSync(file)) {
    fs.rmSync(file, { force: true })
    console.log('已删除受限熔断标记。下次请求会真实打到上游，请确认账号已解除限制。')
  } else {
    console.log('当前没有受限熔断标记。')
  }
}

async function preflight() {
  console.log('== 1. 健康检查')
  let health
  try {
    const res = await fetch(`${BASE}/healthz`)
    health = await res.json()
    if (res.ok && health.ok) ok(`代理运行中 pid=${health.pid} upstream=${health.upstream}`)
    else bad(`healthz 返回异常：${JSON.stringify(health)}`)
  } catch (error) {
    bad(`无法连接代理 ${BASE}：${error.message}（先运行 start.cmd 或 node server.mjs）`)
    return false
  }
  if (health.auth?.ok) ok(`小浣熊登录态可用${health.auth.expiresAt ? `，过期时间 ${health.auth.expiresAt}` : ''}`)
  else bad(`小浣熊登录态不可用：${JSON.stringify(health.auth)}（请打开小浣熊桌面端登录）`)
  if (health.restricted) bad(`账号处于本地熔断期，截止 ${health.restricted.until}（detectedAt=${health.restricted.detectedAt}）`)
  else ok('本地熔断标记：无')
  if (health.visibleModels !== null && health.visibleModels !== undefined) ok(`模型目录缓存：${health.visibleModels} 个可见模型`)
  else console.log('  [INFO] 模型目录尚未缓存（首次请求 /v1/models 会拉取）')

  console.log('== 2. /v1/models')
  try {
    const res = await fetch(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${CONFIG.localKey}` } })
    const data = await res.json()
    if (res.ok && Array.isArray(data.data)) {
      ok(`/v1/models 返回 ${data.data.length} 个模型：${data.data.map((m) => m.id).join(', ')}`)
      globalThis.__models = data.data
    } else {
      bad(`/v1/models 失败：HTTP ${res.status} ${JSON.stringify(data).slice(0, 200)}`)
    }
  } catch (error) {
    bad(`/v1/models 请求异常：${error.message}`)
  }

  console.log('== 3. WorkBuddy models.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsFile, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : []
    const raccoonEntries = list.filter((m) => m && typeof m.vendor === 'string' && m.vendor.startsWith('小浣熊'))
    if (raccoonEntries.length > 0) ok(`${modelsFile} 中已登记 ${raccoonEntries.length} 个小浣熊模型`)
    else bad(`${modelsFile} 中没有小浣熊模型，请运行：node sync-workbuddy-models.mjs`)
    const expected = globalThis.__models?.map((m) => m.id) ?? []
    const missing = expected.filter((id) => !raccoonEntries.some((m) => m.id === id))
    if (expected.length > 0 && missing.length === 0) ok('登记条目与 /v1/models 完全一致')
    if (missing.length > 0) bad(`缺少登记：${missing.join(', ')}`)
    for (const e of raccoonEntries.slice(0, 1)) {
      if (e.url === `${BASE}/v1/chat/completions`) ok(`endpoint 指向本地代理：${e.url}`)
      else bad(`endpoint 不是本地代理：${e.url}`)
      if (e.apiKey === CONFIG.localKey) ok('apiKey 与本地代理 localKey 一致')
      else bad('apiKey 与本地代理 localKey 不一致')
    }
  } catch (error) {
    bad(`读取 ${modelsFile} 失败：${error.message}`)
  }
  return true
}

async function liveChat() {
  const model = argValue('--model', 'sn-sensenova-6-9-flash-p')
  const prompt = argValue('--prompt', '用一句话回答：1+1=?')
  console.log(`== 单发实测  model=${model}`)
  const started = Date.now()
  let res
  try {
    res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.localKey}` },
      body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: prompt }] }),
    })
  } catch (error) {
    bad(`请求代理失败：${error.message}`)
    return
  }
  if (!res.ok) {
    const text = await res.text()
    bad(`上游返回 HTTP ${res.status}：${text.slice(0, 400)}`)
    if (res.status === 429 && text.includes('200109')) {
      console.log('  [STOP] 命中 200109：立即停手，不要重试。等待账号自动恢复。')
      process.exitCode = 2
    }
    return
  }
  const contentType = res.headers.get('content-type') || ''
  if (!contentType.includes('text/event-stream')) {
    const text = await res.text()
    console.log('  非 SSE 响应：', text.slice(0, 500))
    return
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let textOut = ''
  let reasoning = ''
  let usage = null
  let firstChunkAt = null
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const chunk = JSON.parse(payload)
        if (chunk.usage) usage = chunk.usage
        const delta = chunk.choices?.[0]?.delta
        if (delta) {
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            reasoning += delta.reasoning_content
            if (firstChunkAt === null) firstChunkAt = Date.now()
          }
          if (typeof delta.content === 'string' && delta.content) {
            textOut += delta.content
            if (firstChunkAt === null) firstChunkAt = Date.now()
          }
        }
      } catch {
        /* 忽略单个坏帧 */
      }
    }
  }
  const ms = Date.now() - started
  const ttft = firstChunkAt ? firstChunkAt - started : null
  console.log(`  reasoning 字数: ${reasoning.length}${reasoning ? ` | 片段: ${reasoning.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`)
  console.log(`  正文: ${textOut.replace(/\s+/g, ' ').slice(0, 300)}`)
  console.log(`  usage: ${JSON.stringify(usage)}`)
  console.log(`  耗时: ${ms}ms${ttft !== null ? `，首字 ${ttft}ms` : ''}`)
  if (textOut || reasoning) ok('单发实测成功（HTTP 200，正常 SSE）')
  else bad('收到 200 但没有文本/推理内容')
}

if (argv.includes('--clear-restricted')) {
  await clearRestricted()
} else {
  const reachable = await preflight()
  if (reachable && argv.includes('--chat')) await liveChat()
  console.log(failures === 0 ? '\n结论：自检通过。' : `\n结论：${failures} 项未通过。`)
  process.exitCode = failures === 0 ? 0 : 1
}
