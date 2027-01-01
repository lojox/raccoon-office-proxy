#!/usr/bin/env node
/**
 * setup.mjs — raccoon-office-proxy 安装器
 * ---------------------------------------
 * 把技能包安装到指定目录（默认 ~/.workbuddy/skills/raccoon-office-proxy）：
 *   1) 复制 scripts/ 下的全部运行文件（server.mjs / verify.mjs / sync-workbuddy-models.mjs /
 *      start.cmd / stop.cmd / open-raccoon.cmd / install-autostart.ps1 / uninstall-autostart.ps1 /
 *      watchdog.ps1 / install-watchdog.ps1 / uninstall-watchdog.ps1）
 *   2) 目标目录没有 config.json 时，用 assets/config.example.json 生成一份，
 *      随机填充 localKey（32 字节 hex），并把 authFile 指向当前用户主目录；
 *   3) 按需注册登录自启计划任务（--autostart）、注册看门狗任务（--watchdog），或直接启动代理（--start）。
 *   4) 支持 --accounts 查看当前登录账号与有效期（用于确认“用的是谁的账号”）。
 *
 * 幂等：重复执行只覆盖脚本文件；已存在的 config.json / logs / state 一律不动。
 *
 * 用法：
 *   node scripts/setup.mjs [--target <dir>] [--autostart] [--watchdog] [--start]
 *        [--port <n>] [--auth-file <path>] [--models-file <path>]
 *   node scripts/setup.mjs --accounts
 *
 * 账号无关：authFile 默认解析为「当前用户主目录」下的桌面端登录态，
 * 谁在这台机器上登录小浣熊桌面端，代理就用谁的 token。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

/** 读取 JWT payload（只解析，不校验签名），用于显示当前账号与到期时间。 */
function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.')
    if (parts.length !== 3) return null
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
  } catch {
    return null
  }
}

/** 把账号标识打码：只保留前 6 位与后 4 位。 */
function maskId(value) {
  const s = String(value || '')
  if (s.length <= 12) return s
  return `${s.slice(0, 6)}***${s.slice(-4)}`
}

/** 读取当前登录态文件并打印账号信息；缺失/过期时给出明确提示。 */
function showAccounts() {
  const file = path.join(TARGET, 'config.json')
  if (!fs.existsSync(file)) fail(`未找到 ${file}，请先运行安装：node scripts/setup.mjs`)
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  const authFile = cfg.upstream.authFile
  if (!fs.existsSync(authFile)) {
    console.log(`[accounts] 未找到登录态文件：${authFile}`)
    console.log('[accounts] 请打开小浣熊桌面端并登录（或运行 scripts/open-raccoon.cmd）。')
    return
  }
  let data
  try {
    data = JSON.parse(fs.readFileSync(authFile, 'utf8'))
  } catch (error) {
    console.log(`[accounts] 登录态文件解析失败：${error.message}`)
    return
  }
  const payload = decodeJwtPayload(data.access_token)
  const exp = payload && typeof payload.exp === 'number' ? new Date(payload.exp * 1000) : null
  console.log(`[accounts] 登录态文件: ${authFile}`)
  console.log(`[accounts] 账号(sub): ${payload ? maskId(payload.sub) : '(无法解析)'}`)
  console.log(`[accounts] office_identity: ${data.office_identity ?? '(无)'}`)
  console.log(`[accounts] 过期时间: ${exp ? exp.toISOString() : '(未知)'}`)
  if (exp && exp.getTime() < Date.now()) console.log('[accounts] 已过期：请在桌面端重新登录。')
  console.log('')
  console.log('[accounts] 换账号：打开小浣熊桌面端 → 退出登录 → 登录另一个账号，然后重跑 verify.mjs 即可，无需改配置。')
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const SKILL_ROOT = path.dirname(SCRIPT_DIR) // 技能包根目录（scripts/ 的上一层）
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
/** 读取 `--key value` 形式的参数。 */
function argValue(name, fallback) {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const TARGET = path.resolve(argValue('--target', path.join(os.homedir(), '.workbuddy', 'skills', 'raccoon-office-proxy')))
const CONFIG_FILE = path.join(TARGET, 'config.json')
const EXAMPLE = path.join(SKILL_ROOT, 'assets', 'config.example.json')
const RUNTIME_FILES = [
  'server.mjs',
  'verify.mjs',
  'sync-workbuddy-models.mjs',
  'start.cmd',
  'stop.cmd',
  'open-raccoon.cmd',
  'install-autostart.ps1',
  'uninstall-autostart.ps1',
  'watchdog.ps1',
  'install-watchdog.ps1',
  'uninstall-watchdog.ps1',
]

/** 判断路径是否已经处于 scripts 子目录布局。 */
const isInstalled = path.resolve(TARGET) === path.resolve(SKILL_ROOT)

function fail(message) {
  console.error(`[setup] ${message}`)
  process.exit(1)
}

/** 复制运行脚本到目标目录的 scripts/ 子目录；从安装目录自调用时跳过复制。 */
function copyRuntime() {
  const dest = path.join(TARGET, 'scripts')
  if (isInstalled) return { copied: 0, dest, skipped: true }
  fs.mkdirSync(dest, { recursive: true })
  let copied = 0
  for (const name of RUNTIME_FILES) {
    const src = path.join(SCRIPT_DIR, name)
    if (!fs.existsSync(src)) fail(`技能包缺少运行文件：${src}`)
    fs.copyFileSync(src, path.join(dest, name))
    copied += 1
  }
  return { copied, dest, skipped: false }
}

/** 复制 SKILL.md 与 references/ 到目标目录，让安装后的技能能被加载与查阅。 */
function copyDocs() {
  if (isInstalled) return 0
  let copied = 0
  const skillMd = path.join(SKILL_ROOT, 'SKILL.md')
  if (fs.existsSync(skillMd)) {
    fs.copyFileSync(skillMd, path.join(TARGET, 'SKILL.md'))
    copied += 1
  }
  const refSrc = path.join(SKILL_ROOT, 'references')
  if (fs.existsSync(refSrc)) {
    const refDest = path.join(TARGET, 'references')
    fs.mkdirSync(refDest, { recursive: true })
    for (const name of fs.readdirSync(refSrc)) {
      const src = path.join(refSrc, name)
      if (!fs.statSync(src).isFile()) continue
      fs.copyFileSync(src, path.join(refDest, name))
      copied += 1
    }
  }
  const assetsSrc = path.join(SKILL_ROOT, 'assets')
  if (fs.existsSync(assetsSrc)) {
    const assetsDest = path.join(TARGET, 'assets')
    fs.mkdirSync(assetsDest, { recursive: true })
    for (const name of fs.readdirSync(assetsSrc)) {
      const src = path.join(assetsSrc, name)
      if (!fs.statSync(src).isFile()) continue
      fs.copyFileSync(src, path.join(assetsDest, name))
      copied += 1
    }
  }
  return copied
}

/** 首次安装时生成 config.json；已存在则跳过。 */
function ensureConfig() {
  if (fs.existsSync(CONFIG_FILE)) return { created: false, file: CONFIG_FILE }
  if (!fs.existsSync(EXAMPLE)) fail(`技能包缺少配置模板：${EXAMPLE}`)
  const cfg = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'))
  cfg.localKey = crypto.randomBytes(32).toString('hex')
  if (flag('--port')) {
    const port = Number(argValue('--port'))
    if (!Number.isInteger(port) || port <= 0 || port > 65535) fail(`--port 非法：${argValue('--port')}`)
    cfg.port = port
  }
  cfg.upstream.authFile = argValue('--auth-file', path.join(os.homedir(), '.office-raccoon', 'agent', 'config', 'auth.json'))
  // 防御：模板若仍带占位符，说明生成逻辑没走到位，直接报错而不是带病运行。
  if (!cfg.upstream.authFile || cfg.upstream.authFile.includes('REPLACE_WITH')) {
    fail(`authFile 解析异常：${cfg.upstream.authFile}`)
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  return { created: true, file: CONFIG_FILE, port: cfg.port }
}

/** 在 Windows 上用 PowerShell 执行脚本；返回 { status, stdout, stderr }。 */
function runPowerShell(scriptPath, extraArgs = []) {
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...extraArgs], {
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (res.error) fail(`无法执行 ${scriptPath}：${res.error.message}`)
  if (res.status !== 0) fail(`${path.basename(scriptPath)} 失败（退出码 ${res.status}）：${(res.stderr || res.stdout || '').trim()}`)
  return res.stdout.trim()
}

function main() {
  console.log(`[setup] 技能包目录: ${SKILL_ROOT}`)
  console.log(`[setup] 安装目标:   ${TARGET}`)

  if (flag('--accounts')) {
    showAccounts()
    return
  }

  const { copied, dest, skipped } = copyRuntime()
  if (skipped) console.log('[setup] 当前就是从安装目录执行，跳过复制到自身。')
  else console.log(`[setup] 已复制 ${copied} 个运行文件 -> ${dest}`)
  const docs = copyDocs()
  if (docs > 0) console.log(`[setup] 已复制 ${docs} 个文档文件（SKILL.md / references）`) 

  const cfg = ensureConfig()
  if (cfg.created) {
    console.log(`[setup] 已生成 ${CONFIG_FILE}（随机 localKey，端口 ${cfg.port}）`)
    console.log('[setup] 提示：密钥只在本机 config.json 中，不要外传。')
  } else {
    console.log(`[setup] 复用已有 ${CONFIG_FILE}`)
  }

  if (flag('--autostart')) {
    console.log(runPowerShell(path.join(TARGET, 'scripts', 'install-autostart.ps1')))
  }

  if (flag('--watchdog')) {
    console.log(runPowerShell(path.join(TARGET, 'scripts', 'install-watchdog.ps1')))
  }

  if (flag('--start')) {
    const res = spawnSync('cmd.exe', ['/c', path.join(TARGET, 'scripts', 'start.cmd')], { encoding: 'utf8', timeout: 60_000 })
    if (res.status !== 0) fail(`start.cmd 失败：${(res.stderr || res.stdout || '').trim()}`)
    console.log((res.stdout || '').trim())
  }

  console.log('')
  console.log('[setup] 下一步（在安装目录执行）：')
  console.log(`  cd "${TARGET}"`)
  console.log('  node scripts/sync-workbuddy-models.mjs   # 把模型写进 ~/.workbuddy/models.json')
  console.log('  node scripts/verify.mjs                  # 自检（不打上游）')
  console.log('  node scripts/verify.mjs --chat           # 可选：单发实测，消耗 1 次额度')
  console.log('  cmd /c scripts\\start.cmd                 # 启动代理（计划任务，登录自启）')
  console.log('  powershell -ExecutionPolicy Bypass -File scripts\\install-watchdog.ps1   # 可选：每 2 分钟看门狗')
  console.log('  模型下拉里选「小浣熊 · sn-...」即可使用。')
}

main()
