# raccoon-office-proxy

> 把商汤小浣熊（Raccoon Office / SenseNova）桌面端账号，通过本地 OpenAI 兼容反代接入 WorkBuddy 自定义模型。

WorkBuddy → 本地代理 `http://127.0.0.1:18770/v1` → 小浣熊 `https://xiaohuanxiong.com/api/web/llm/v2`

代理把 WorkBuddy 的 OpenAI 请求改写成小浣熊官方桌面端（box-agent-acp，openai 2.8.0 + httpx）的 wire，
并把可见模型写进 `~/.workbuddy/models.json`（自定义模型分组「小浣熊 · sn-...」），
模型倍率（`billing`）同步为 WorkBuddy 的 `credits` 字段。

**本包不含任何账号、token 或密钥。** 登录态由每台机器自己的小浣熊桌面端维护，谁登录谁生效。

---

## 特性

- **零依赖**：单个 `server.mjs`（Node >= 18），只用内置 `node:http` / `node:https` / `fetch`
- **OpenAI 兼容**：`/v1/models`、`/v1/models/info`、`/v1/chat/completions`（流式透传 + 非流式聚合 + 工具调用）
- **wire 复刻**：`AsyncOpenAI/Python 2.8.0` + 全套 `X-Stainless-*`，**不发 `X-Client-Name`**（该头单独即触发 429 `code 200109`）
- **个人账号兼容**：`office_identity="personal"` 时不发 `X-Org-Code`（发了会 400 `org_not_found_error`）
- **思考档位**：只发顶层 `raccoon_thinking_level`，按 catalog 的 `display_levels` 映射（`high` → `level_3`，`max` → `level_5`）
- **账号无关**：每次请求实时读 `~/.office-raccoon/agent/config/auth.json`，换账号不用改配置
- **200109 防护**：命中即写 `state/restricted.json` 熔断 13 小时，期间本地直接返回 429，不轰炸上游
- **节流**：上游单并发 + 最小间隔 1200ms
- **倍率显示**：把 `billing_effective_multiplier` 写进 WorkBuddy 的 `credits` 字段，模型选择器显示「消耗速度 · x0.40 倍率」
- **进程看门狗**：计划任务 `raccoon-office-proxy-watchdog` 每 2 分钟探一次 `/healthz`，代理进程被杀后自动按 pid 清理并重新拉起

## 安装

运行需要 Node.js >= 18，以及本机已登录的小浣熊桌面端（Windows）。

```bash
cd <解压后的目录>
node scripts/setup.mjs --autostart --watchdog --start
cd ~/.workbuddy/skills/raccoon-office-proxy
node scripts/sync-workbuddy-models.mjs   # 把模型写进 ~/.workbuddy/models.json
node scripts/verify.mjs                  # 自检（不打上游）
```

装完在 WorkBuddy 聊天输入框的模型下拉里选 `小浣熊 · sn-...` 即可。

## 日常命令

```bash
cd ~/.workbuddy/skills/raccoon-office-proxy
node scripts/verify.mjs                    # 自检：健康 / 登录态 / 熔断 / 模型登记一致性
node scripts/verify.mjs --chat             # 单发实测（真实消耗 1 次上游额度）
node scripts/verify.mjs --clear-restricted # 账号 200109 恢复后清熔断标记
node scripts/setup.mjs --accounts          # 看当前登录账号、office_identity、有效期
node scripts/sync-workbuddy-models.mjs     # 模型目录有变动时重写 models.json（先备份）
cmd /c scripts\start.cmd                   # 经计划任务启动（脱离会话进程组）
cmd /c scripts\stop.cmd                    # 停止
powershell -ExecutionPolicy Bypass -File scripts\install-watchdog.ps1     # 注册看门狗（每 2 分钟探活）
powershell -ExecutionPolicy Bypass -File scripts\uninstall-watchdog.ps1   # 移除看门狗
powershell Get-ScheduledTaskInfo -TaskName 'raccoon-office-proxy-watchdog'  # 看最近一次探活结果
```

## 目录结构

```
raccoon-office-proxy/
├── SKILL.md                     # WorkBuddy 技能定义（触发词、硬约束、排错速查）
├── assets/
│   └── config.example.json      # 配置模板（localKey / authFile 均为占位符）
├── references/
│   ├── wire.md                  # 上游请求头 / 请求体 / 思考档位映射
│   ├── troubleshooting.md       # 症状 → 处理
│   └── model-hang-fix.md        # 模型卡死复盘（单并发队列锁死 → 看门狗补丁）
└── scripts/
    ├── server.mjs               # 代理本体
    ├── setup.mjs                # 安装器（复制 + 生成配置 + 自启 / 启动）
    ├── verify.mjs               # 自检
    ├── sync-workbuddy-models.mjs
    ├── start.cmd / stop.cmd / open-raccoon.cmd
    ├── install-autostart.ps1 / uninstall-autostart.ps1
    ├── watchdog.ps1                      # 进程看门狗（探活 + 按 pid 清理 + 重新拉起）
    ├── install-watchdog.ps1 / uninstall-watchdog.ps1
    └── normalize_encoding.py             # 换行 / 编码归一
```

安装后技能根目录会有 `config.json`、`logs/`、`state/`，运行脚本在 `scripts/` 下。
三个 Node 脚本都做了布局兼容：`config.json` 与脚本同目录用脚本目录，否则向上取一层作为根目录。

## 配置

安装时自动生成 `config.json`（`localKey` 随机 32 字节 hex，`authFile` 指向当前用户主目录）：

```jsonc
{
  "host": "127.0.0.1",
  "port": 18770,
  "localKey": "<随机>",
  "upstream": {
    "apiBase": "https://xiaohuanxiong.com/api/web/llm/v2",
    "authFile": "<当前用户主目录>/.office-raccoon/agent/config/auth.json",
    "wire": { /* 请求头取值，见 references/wire.md */ }
  },
  "throttle": { "minIntervalMs": 1200 },
  "restricted": { "cooldownMs": 46800000 },
  "catalog": { "cacheTtlMs": 600000 },
  "excludeModels": ["sn-deepseek-v4-1-flash-1017-p"]
}
```

## 倍率（billing）

上游 `model_catalog` 每个模型带 `billing_multiplier` / `billing_effective_multiplier` / `billing_status` / `billing_discounts`，
代理归一化成 `billing` 字段，`/v1/models` 与 `/v1/models/info` 都返回：

```bash
curl -H "Authorization: Bearer <localKey>" http://127.0.0.1:18770/v1/models
```

`sync-workbuddy-models.mjs` 把生效倍率写成 WorkBuddy 的 `credits` 字段（`x0.40` 形式），
在模型下拉里显示为「消耗速度 · x0.40 倍率」。

| 模型 | 原价 | 生效 | 状态 |
|---|---|---|---|
| sn-sensenova-6-9-flash-p | 0.5 | 0 | 限时免费 |
| sn-sensenova-6-8-flash-lite-p | 0.5 | 0 | 限时免费 |
| sn-deepseek-v4-1-flash-1214-p | 0.5 | 0.4 | 限时折扣 |
| sn-minimax-m4-p | 1 | 0.6 | 限时折扣 |
| sn-glm-5-3-flash-p | 0.2 | 0.2 | 正常 |
| sn-glm-5-4-p | 1 | 1 | 正常 |
| sn-qwen4-max-p | 0.75 | 0.75 | 正常 |
| sn-kimi-k3-2-flash-p | 0.5 | 0.4 | 限时折扣 |
| sn-kimi-k3-1-pro-p | 1 | 1 | 正常 |

## 账号与登录态

- 登录态来自小浣熊桌面端：`~/.office-raccoon/agent/config/auth.json`（`access_token` + `office_identity`）。
- 代理不保存 token，每次请求实时读取；桌面端换号 / 重登后立即生效，无需改配置或重启代理。
- 到期前需在桌面端重新登录（JWT `exp` 可查：`node scripts/setup.mjs --accounts`）。
- 桌面端主程序：`C:\Program Files\@raccoonoffice-desktop\商汤小浣熊.exe`（桌面 / 开始菜单「商汤小浣熊」）。

## 回滚

```bash
# 1) 从 WorkBuddy 移除小浣熊模型（保留其它自定义模型）
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.workbuddy/models.json';const a=JSON.parse(fs.readFileSync(p,'utf8'));const keep=a.filter(m=>!String(m.vendor||'').startsWith('小浣熊'));fs.copyFileSync(p,p+'.bak-'+Date.now());fs.writeFileSync(p,JSON.stringify(keep,null,2))"
# 2) 停代理并取消自启
cmd /c scripts\stop.cmd
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1
powershell -ExecutionPolicy Bypass -File scripts\uninstall-watchdog.ps1
```

## 排错

见 [`raccoon-office-proxy/references/troubleshooting.md`](raccoon-office-proxy/references/troubleshooting.md)。
最常见两条：

| 症状 | 处理 |
|---|---|
| 报 429 `code 200109` | 账号级临时限制。停手，等 13 小时自解；`node scripts/verify.mjs --clear-restricted` 清标记 |
| 报 400 `org_not_found_error` | 个人账号误发了 `X-Org-Code: personal`，检查 `readAuth()` 的归一化逻辑 |
| WorkBuddy 一直「等待模型响应」但 `/healthz` 正常 | 单并发队列被悬挂 task 锁死。`stop.cmd` → `start.cmd` 恢复；确认 `server.mjs` 含看门狗补丁。详见 `references/model-hang-fix.md` |
| 代理进程被杀 / 端口没人监听 | 看门狗任务每 2 分钟探活并自动拉起；`logs/watchdog.log` 有 `healthz DOWN` → `recovered: healthz ok`。手动恢复：`cmd /c scripts\start.cmd` |

## 文档

- [`raccoon-office-proxy/SKILL.md`](raccoon-office-proxy/SKILL.md) — 技能说明、硬约束、运维规矩
- [`raccoon-office-proxy/references/wire.md`](raccoon-office-proxy/references/wire.md) — 上游 wire 全量对照
- [`raccoon-office-proxy/references/troubleshooting.md`](raccoon-office-proxy/references/troubleshooting.md) — 症状 → 处理
- [`raccoon-office-proxy/references/model-hang-fix.md`](raccoon-office-proxy/references/model-hang-fix.md) — 模型卡死复盘（队列锁死根因、看门狗补丁、验证）
- [`小浣熊接入WorkBuddy-交付说明.md`](小浣熊接入WorkBuddy-交付说明.md) — 完整交付记录（MODIFIED / DIFF / VERIFICATION / ROLLBACK）
