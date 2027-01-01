#!/usr/bin/env node
/**
 * sync-workbuddy-models.mjs
 * -------------------------
 * 把小浣熊代理 /v1/models 返回的可用模型，写入 WorkBuddy 的本地自定义模型文件
 * （~/.workbuddy/models.json），让它们出现在「设置 → 模型 → 自定义模型」和
 * 聊天模型下拉的「自定义模型」分组里。
 *
 * 行为：
 *   1. 读取同目录 config.json 里的端口与 localKey；
 *   2. 请求 http://127.0.0.1:<port>/v1/models；
 *   3. 备份现有 models.json 为 models.json.bak-<epochMs>；
 *   4. 只替换上一次由本脚本管理的条目（state/managed-models.json 记录），保留用户其它自定义模型；
 *   5. 写回 models.json（保持原有数组/对象形态），并更新 state/managed-models.json。
 *
 * 用法：
 *   node sync-workbuddy-models.mjs            # 需要代理已启动
 *   node sync-workbuddy-models.mjs --dry-run  # 只打印将写入的条目，不落盘
 *   node sync-workbuddy-models.mjs --models-file <path>
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
// 与 server.mjs 相同的布局兼容：config.json 在脚本同目录用脚本目录，否则取上一层（scripts/ 布局）。
const ROOT = fs.existsSync(path.join(SCRIPT_DIR, 'config.json')) ? SCRIPT_DIR : path.dirname(SCRIPT_DIR)
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))

const argv = process.argv.slice(2)
const DRY_RUN = argv.includes('--dry-run')
/** 读取 `--key value` 形式参数。 */
function argValue(name, fallback) {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const MODELS_FILE = argValue('--models-file', path.join(os.homedir(), '.workbuddy', 'models.json'))
const PROXY = argValue('--proxy', `http://${CONFIG.host}:${CONFIG.port}`)
const STATE_FILE = path.join(ROOT, 'state', 'managed-models.json')
const VENDOR = '小浣熊 (Raccoon Office)'
const NAME_PREFIX = '小浣熊 · '

/** 备份并写回 JSON 文件（UTF-8 无 BOM，LF）。 */
function writeJsonWithBackup(file, data) {
  if (DRY_RUN) return null
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let backup = null
  if (fs.existsSync(file)) {
    backup = `${file}.bak-${Date.now()}`
    fs.copyFileSync(file, backup)
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8')
  return backup
}

/** 把 /v1/models 的条目转换成 WorkBuddy models.json 的模型对象。 */
function toWorkBuddyModel(model) {
  const endpoint = `${PROXY}/v1/chat/completions`
  const entry = {
    id: model.id,
    name: `${NAME_PREFIX}${model.id}`,
    vendor: VENDOR,
    url: endpoint,
    apiKey: CONFIG.localKey,
    supportsToolCall: true,
    supportsImages: Array.isArray(model.tags) && model.tags.includes('vision'),
    supportsReasoning: model.thinking?.supported === true,
    useCustomProtocol: false,
    maxInputTokens: model.context_window || 512000,
    maxOutputTokens: model.max_tokens || 100000,
  }
  if (model.thinking?.supported === true) {
    entry.reasoning = {
      defaultEffort: 'medium',
      supportedEfforts: ['low', 'medium', 'high', 'max'],
    }
    if (model.thinking?.can_disable === false) entry.reasoning.canDisableThinking = false
  }
  // 倍率：WorkBuddy 模型选择器显示「消耗速度」用 credits 字段，格式为 `x0.21`。
  // 取上游 billing_effective_multiplier（实际生效倍率），没有则回退 billing_multiplier。
  const billing = model.billing || {}
  const mult =
    typeof billing.effectiveMultiplier === 'number'
      ? billing.effectiveMultiplier
      : typeof billing.multiplier === 'number'
        ? billing.multiplier
        : null
  if (mult !== null) {
    entry.credits = `x${mult.toFixed(2)}`
  }
  return entry
}

async function main() {
  let payload
  try {
    const res = await fetch(`${PROXY}/v1/models`, { headers: { Authorization: `Bearer ${CONFIG.localKey}` } })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    payload = await res.json()
  } catch (error) {
    console.error(`[sync] 无法从小浣熊代理获取模型列表（${PROXY}）：${error.message}`)
    console.error('[sync] 请先启动代理：node server.mjs 或运行 start.cmd')
    process.exit(1)
  }

  const models = Array.isArray(payload.data) ? payload.data : []
  const entries = models.map(toWorkBuddyModel)

  // 读取现有 models.json（兼容数组形态与 { models: [...] } 形态）
  let existingShape = 'array'
  let existingList = []
  if (fs.existsSync(MODELS_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'))
      if (Array.isArray(parsed)) {
        existingShape = 'array'
        existingList = parsed
      } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.models)) {
        existingShape = 'object'
        existingList = parsed.models
      } else {
        throw new Error('不是数组，也没有 models 数组')
      }
    } catch (error) {
      console.error(`[sync] 现有 ${MODELS_FILE} 解析失败：${error.message}`)
      process.exit(1)
    }
  }

  // 读取上一次由本脚本管理的模型 id
  let managedBefore = []
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    if (Array.isArray(state.ids)) managedBefore = state.ids
  } catch {
    /* 首次运行没有 state */
  }
  const managedSet = new Set([...managedBefore, ...entries.map((e) => e.id)])
  const kept = existingList.filter((m) => m && typeof m === 'object' && !managedSet.has(m.id) && !String(m.vendor || '').startsWith('小浣熊'))
  const merged = [...kept, ...entries]

  let out
  if (existingShape === 'object') {
    const parsed = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'))
    out = { ...parsed, models: merged }
    out.availableModels = [...new Set([...(Array.isArray(parsed.availableModels) ? parsed.availableModels : []).filter((id) => !managedSet.has(id)), ...entries.map((e) => e.id)])]
  } else {
    out = merged
  }

  if (DRY_RUN) {
    console.log(JSON.stringify(out, null, 2))
    return
  }

  // 单文件写入（不递归删除任何东西）
  const backup = writeJsonWithBackup(MODELS_FILE, out)
  fs.writeFileSync(STATE_FILE, JSON.stringify({ ids: entries.map((e) => e.id), syncedAt: new Date().toISOString(), modelsFile: MODELS_FILE }, null, 2), 'utf8')

  console.log(`[sync] 已写入 ${entries.length} 个小浣熊模型 → ${MODELS_FILE}`)
  if (backup) console.log(`[sync] 原文件已备份 → ${backup}`)
  for (const e of entries) console.log(` - ${e.id}  (ctx ${e.maxInputTokens}, maxOut ${e.maxOutputTokens}, reasoning=${e.supportsReasoning})`)
}

main().catch((error) => {
  console.error('[sync] 失败：', error)
  process.exit(1)
})
