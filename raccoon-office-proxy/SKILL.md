---
name: raccoon-office-proxy
description: "通过本地 OpenAI 兼容反代，把商汤小浣熊（Raccoon Office / SenseNova / xiaohuanxiong.com）的模型账号 接入 WorkBuddy 的自定义模型（~/.workbuddy/models.json）。覆盖：安装技能包、启动/停止/自检代理、同步模型到 WorkBuddy、复刻官方桌面端 Python agent wire（无 X-Client-Name、顶层 raccoon_thinking_level、stream_options、 稳定 X-RACCOON-Session-ID），个人账号不发 X-Org-Code，429/200109 账号级临时限制的本地熔断与排查。 用户提到 小浣熊 / 商汤 / SenseNova / raccoon-office / 反代小浣熊 / xiaohuanxiong / 接入 WorkBuddy / WorkBuddy 自定义模型 / models.json / 200109 时必须触发。"
description_zh: "把商汤小浣熊（Raccoon Office）模型账号通过本地 OpenAI 兼容反代接入 WorkBuddy 自定义模型：安装、启动、自检、模型同步、wire 复刻与 200109 熔断。"
description_en: "Local OpenAI-compatible proxy that plugs Raccoon Office (SenseNova) accounts into WorkBuddy custom models, with wire replication and 200109 circuit breaker."
version: "2.0.0"
agent_created: true
---


# raccoon-office-proxy：把小浣熊接入 WorkBuddy

> 快照日期：2027-01-01 实测通过（HTTP 200 SSE + 工具调用 + 非流式聚合）。
> **凭据规则**：access_token 不写入本技能、日志或聊天；代理运行时从 `~/.office-raccoon/agent/config/auth.json` 读取。

## 0. 一句话

WorkBuddy → 本地代理 `http://127.0.0.1:18770/v1` → 小浣熊 `https://xiaohuanxiong.com/api/web/llm/v2`。
代理把 WorkBuddy 的 OpenAI 请求改写成小浣熊官方桌面端（box-agent-acp，openai 2.8.0 + httpx）的 wire，
并把可见模型写进 `~/.workbuddy/models.json`（自定义模型分组「小浣熊 · sn-...」）。

## 1. 安装（一次性）

本技能包自包含，运行只需要 Node.js >= 18 和本机已登录的小浣熊桌面端。装到用户级技能目录：

```bash
cd "<安装目录>"                       # 把技能包解压后的根目录
node scripts/setup.mjs --autostart --start
```

安装器做的事（幂等，重复执行只覆盖脚本与文档，不动已有 `config.json` / `logs` / `state`）：

1. 把 `scripts/` 下的运行文件复制到 `~/.workbuddy/skills/raccoon-office-proxy/scripts/`；
2. 把 `SKILL.md` 与 `references/` 复制到目标目录；
3. 目标目录没有 `config.json` 时，用 `assets/config.example.json` 生成，随机填充 `localKey`，`authFile` 指向当前用户主目录；
4. `--autostart` 注册登录自启计划任务；`--watchdog` 注册每 2 分钟看门狗任务（进程死了自动拉回）；`--start` 立即启动代理。

本包内**不含** `config.json`、`localKey`、`logs/`、`state/`、登录态，可安全分发。

装完再跑一次模型登记与自检：

```bash
cd "<安装目录>"
node scripts/sync-workbuddy-models.mjs
node scripts/verify.mjs
```

手动安装（不想用安装器）：把 `scripts/` 下的文件复制到技能根目录，复制 `assets/config.example.json` 为 `config.json` 并替换 `localKey`，然后按上面的命令执行。

## 1.5 账号无关 / 换账号

本技能包**不绑定任何账号**：`config.json` 的 `upstream.authFile` 由安装器解析成
「当前用户主目录」下的桌面端登录态（`~/.office-raccoon/agent/config/auth.json`）。
谁在这台机器上登录了小浣熊桌面端，代理就实时用谁的 token —— 每次请求都会重读该文件，不缓存到配置里。

- **换账号**：打开小浣熊桌面端 → 退出登录 → 登录另一个账号，然后 `node scripts/verify.mjs` 确认即可，**不需要改配置、不需要重启代理**。
- **查看当前是谁的账号**：

```bash
cd "<安装目录>"
node scripts/setup.mjs --accounts      # 显示账号(sub)、office_identity、有效期；缺失/过期会提示
```

- **把包发给别人**：把 `raccoon-office-proxy.zip` 给对方，对方在自己的机器上解压后运行 `node scripts/setup.mjs --autostart --start`。
  他装出来的 `config.json` 里 `localKey` 是随机生成的、`authFile` 指向他自己的主目录，与你的账号完全无关。
  包里不含任何账号 token，也不含你的 `config.json`。

## 2. 文件地图

| 路径 | 作用 |
|------|------|
| `scripts/server.mjs` | 代理本体（Node >= 18，无三方依赖）。`/healthz`、`/v1/models`、`/v1/models/info`、`/v1/chat/completions` |
| `scripts/setup.mjs` | 安装器：复制运行文件、生成配置、注册自启、启动 |
| `scripts/sync-workbuddy-models.mjs` | 调 `/v1/models` → 备份并写入 `~/.workbuddy/models.json`（只替换自己管理的条目） |
| `scripts/verify.mjs` | 自检：健康、登录态、熔断、models、models.json 一致性；`--chat` 单发实测；`--clear-restricted` 清熔断 |
| `scripts/start.cmd` / `scripts/stop.cmd` | 经计划任务启动（`state/server.pid`）/ 按 pid 停止 |
| `scripts/open-raccoon.cmd` | 确保代理在线 + 打开小浣熊桌面端登录窗口 |
| `scripts/install-autostart.ps1` / `scripts/uninstall-autostart.ps1` | 注册 / 删除登录自启计划任务 `raccoon-office-proxy` |
| `scripts/watchdog.ps1` | 进程看门狗：探 `/healthz`，不通则按 pid 杀掉僵死进程并重新拉起计划任务（每 2 分钟一次） |
| `scripts/install-watchdog.ps1` / `scripts/uninstall-watchdog.ps1` | 注册 / 删除看门狗计划任务 `raccoon-office-proxy-watchdog` |
| `assets/config.example.json` | 配置模板（`localKey` 为占位符，不含任何真实密钥） |
| `references/wire.md` | 上游 wire 全量对照（请求头、请求体、思考档位映射） |
| `references/troubleshooting.md` | 症状 → 处理速查，含实测复盘 |
| `references/verification.md` | 2027-01-01 的实测记录与证据 |
| `config.json`（安装时生成） | 端口、`localKey`、上游地址、wire 头取值、节流、熔断冷却、排除模型 |
| `logs/proxy.log` | 结构化日志（不含 token、不含消息正文；默认记录请求体顶层键名便于排错） |
| `state/` | `server.pid`、`restricted.json`（200109 熔断）、`catalog-cache.json`、`managed-models.json` |

**布局约定**：技能根目录放 `config.json` / `logs/` / `state/`，运行脚本在 `scripts/` 下。
三个 Node 脚本都做了布局兼容——`config.json` 与脚本同目录时用脚本目录，否则向上取一层作为根目录。
所以把脚本平铺到根目录（旧布局）也能跑。

## 3. 日常命令

```bash
cd "<安装目录>"
cmd //c scripts\\start.cmd                 # 后台启动（走计划任务，脱离会话进程组）
powershell -ExecutionPolicy Bypass -File scripts\\install-watchdog.ps1   # 注册看门狗（每 2 分钟探活，死了自动拉回）
powershell -ExecutionPolicy Bypass -File scripts\\uninstall-watchdog.ps1 # 移除看门狗
node scripts/verify.mjs                    # 自检（不打上游）
node scripts/sync-workbuddy-models.mjs     # 模型目录有变动时同步到 WorkBuddy
node scripts/verify.mjs --chat --model sn-sensenova-6-9-flash-p   # 单发实测（真实消耗 1 次上游额度）
cmd //c scripts\\stop.cmd                  # 停止
```

WorkBuddy 侧：`设置 → 模型 → 自定义模型` 可看到 9 条 `小浣熊 · sn-...`；聊天输入框模型下拉的「自定义模型」分组里选择即可。
写入 `models.json` 后 WorkBuddy 主进程会自动重新加载（实测 `models` 快照 25 → 34），无需重启。

## 3.5 倍率（billing）显示

上游 `model_catalog` 每个模型带 `billing_multiplier`（原价倍率）、`billing_effective_multiplier`（实际生效倍率）、
`billing_status`（`normal` / `discount` / `limited_free`）、`billing_status_note`（限时免费 / 限时折扣）与 `billing_discounts`（折扣明细）。
代理把它归一化成 `billing` 字段，出现在两个接口的响应里：

```bash
curl -H "Authorization: Bearer <localKey>" "http://127.0.0.1:18770/v1/models"   # 每个 model 带 billing
curl -H "Authorization: Bearer <localKey>" "http://127.0.0.1:18770/v1/models/info?refresh=1"   # 同上，可强制刷新
```

`sync-workbuddy-models.mjs` 把生效倍率写进 WorkBuddy 模型条目的 `credits` 字段（格式 `x0.40`），
聊天输入框模型下拉里会显示为「消耗速度 · x0.40 倍率」。取 `billing_effective_multiplier`，没有则回退 `billing_multiplier`。

| 模型 | 原价 | 生效 | 状态 |
|------|------|------|------|
| sn-sensenova-6-9-flash-p | 0.5 | 0 | 限时免费 |
| sn-deepseek-v4-1-flash-1214-p | 0.5 | 0.4 | 限时折扣 |
| sn-minimax-m4-p | 1 | 0.6 | 限时折扣 |
| sn-glm-5-3-flash-p | 0.2 | 0.2 | 正常 |
| sn-glm-5-4-p | 1 | 1 | 正常 |
| sn-qwen4-max-p | 0.75 | 0.75 | 正常 |
| sn-kimi-k3-2-flash-p | 0.5 | 0.4 | 限时折扣 |
| sn-kimi-k3-1-pro-p | 1 | 1 | 正常 |

> 倍率是上游账号侧的计费系数，与账号相关：换号后倍率可能不同，`verify.mjs` 会重新拉目录。

## 4. 硬约束（200109 防护）

1. **绝不发送 `X-Client-Name`**（任何值，特别是 `@raccoon/office-desktop`）；该头单独即触发 429 + `code 200109`，账号级临时限制约 13 小时。
2. **个人账号不发 `X-Org-Code`**：桌面端 `auth.json` 里 `office_identity="personal"` 不是团队代码，发了会 400 `org_not_found_error`。只有真实团队代码才带该头。
3. **思考档位只发顶层 `raccoon_thinking_level`**（`off` 时省略字段）；绝不发嵌套 `extra_body` / `thinking` / `reasoning_effort`。
4. **`stream_options: {include_usage: true}` 必带**；`stream` 恒为 true，客户端要非流式时代理自己聚合。
5. **登录态由小浣熊桌面端维护**：`~/.office-raccoon/agent/config/auth.json`（当前仅 access_token，无 refresh_token；过期需在桌面端重新登录，代理每次请求自动重读）。
6. **200109 命中即熔断**：代理写 `state/restricted.json`（冷却 13 小时），期间快速返回 429 不再打上游。禁止连环重试探测；确认账号恢复后用 `node scripts/verify.mjs --clear-restricted` 清标记。
7. 上游请求单并发 + 最小间隔 1200ms（`config.json.throttle`）；不要并发压测。
8. **单并发队列必须有兜底看门狗**：任何上游 task 不 settle 就会锁死整条队列（WorkBuddy 表现为「一直等待模型响应」）。`enqueueUpstream` 已对每个 task 套 `Promise.race([task, watchdog])`，`config.json.timeouts.queueMaxMs`（默认 900000ms）到点强制放行并记 `upstream task watchdog fired`。
9. **超时必须是真超时**：`firstByteMs`（连接/首包，默认 120000ms）到点销毁请求，`idleMs`（响应头到达后的空闲，默认 180000ms）有数据即重置。绝不能用空回调 `setTimeout(…, () => {})` 或 `socket.setTimeout(0)` 把超时关掉。
10. **每条出口都要收口**：`res` / `upRes` / `upstreamReq` 的 `error`、`aborted`、`close`、`end` 都要走到幂等的 `finish()`，否则 promise 悬挂。`destroy()` 必须带 error 参数才会触发 `'error'`。
11. **进程死了要有人拉回**：登录自启任务 `raccoon-office-proxy` 只有登录触发、没有失败重启策略，进程被杀后端口会一直是死的。看门狗任务 `raccoon-office-proxy-watchdog` 每 2 分钟探一次 `/healthz`，不通就按 `state/server.pid` 杀掉僵死进程并重新拉起（日志 `logs/watchdog.log`）。看门狗只看「进程活没活」，**不看队列是否卡死**——队列卡死由第 8/9 条的 `queueMaxMs` 兜底。

## 5. 运维硬规矩（2027-01-01 14:45 实测复盘）

1. **禁止用 `start /B` 从 AI 代理的 Bash 会话启动常驻代理**：进程属于会话 Job Object，回合结束会被回收；用户下次发消息得到 `ECONNREFUSED 127.0.0.1:18770`（界面显示“网络连接失败”，而代理日志一条请求都没有）。
2. **正确启动方式**：运行 `scripts/start.cmd`（内部走计划任务），或在 PowerShell 执行 `Start-ScheduledTask -TaskName raccoon-office-proxy`。这样拉起的 node 父进程是 `svchost.exe`（Task Scheduler 服务），不受会话 Job 清理影响。
3. **WorkBuddy 里不需要登录小浣熊**：小浣熊登录态来自官方桌面端 `C:\Program Files\@raccoonoffice-desktop\商汤小浣熊.exe`（桌面/开始菜单均有「商汤小浣熊」快捷方式），登录后写入 `~/.office-raccoon/agent/config/auth.json`，代理每次请求自动重读。
4. 一键「确保代理在线 + 打开小浣熊桌面端登录」：运行 `scripts/open-raccoon.cmd`。

## 6. 回滚

```bash
# 1) 从 WorkBuddy 移除小浣熊模型（保留其它自定义模型）
cd "<安装目录>"
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.workbuddy/models.json';const a=JSON.parse(fs.readFileSync(p,'utf8'));const keep=a.filter(m=>!String(m.vendor||'').startsWith('小浣熊'));fs.copyFileSync(p,p+'.bak-'+Date.now());fs.writeFileSync(p,JSON.stringify(keep,null,2))"
# 2) 停代理并取消自启
cmd //c scripts\\stop.cmd
powershell -ExecutionPolicy Bypass -File scripts\\uninstall-autostart.ps1
# 3) 如需要恢复最初空配置：用 models.json.bak-* 覆盖（仅当无其它自定义模型时）
```

## 7. 排错速查

| 症状 | 处理 |
|------|------|
| 聊天报 401 `AUTH_EXPIRED` / `AUTH_MISSING` | 打开小浣熊桌面端重新登录，确认 `auth.json` mtime 更新；代理自动重读 |
| 报 429 code 200109 | 停手。`state/restricted.json` 已写入，等 13 小时自解；确认恢复后 `node scripts/verify.mjs --clear-restricted` |
| 报 400 `org_not_found_error` | 说明误发了 X-Org-Code；检查 `server.mjs` 对 `office_identity==="personal"` 的处理 |
| WorkBuddy 模型下拉看不到 | `node scripts/verify.mjs` 看 models.json 是否登记；`node scripts/sync-workbuddy-models.mjs` 重跑；仍不行则重开 WorkBuddy 窗口 |
| WorkBuddy 请求报“网络连接失败” | `curl http://127.0.0.1:18770/healthz`；看 `logs/proxy.log` 最近 `chat request accepted` 的 `bodyKeys` |
| 想换端口 / 换 Key | 改 `config.json` 的 `port` / `localKey` → 重启代理 → `node scripts/sync-workbuddy-models.mjs` 重写 models.json |
| 模型目录过期（新模型不出现） | `curl -H "Authorization: Bearer <localKey>" "http://127.0.0.1:18770/v1/models/info?refresh=1"` 或重启代理 |
| WorkBuddy 一直「等待模型响应 / 已处理 15m」但 `/healthz` 正常 | 单并发队列被悬挂的上游 task 锁死。看 `logs/proxy.log` 是否只有 `chat request accepted` 没有 `finished`；立即 `stop.cmd` → `start.cmd` 恢复，并确认 `server.mjs` 含看门狗补丁（`enqueueUpstream` 的 `Promise.race` + `timeouts`）。详见 `references/model-hang-fix.md` |

详细 wire 见 `references/wire.md`，完整排错与实测证据见 `references/troubleshooting.md` 与 `references/model-hang-fix.md`。
