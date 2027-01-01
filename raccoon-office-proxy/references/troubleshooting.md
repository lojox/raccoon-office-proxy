# 排错速查（raccoon-office-proxy）

## 症状 → 处理

| 症状 | 根因 | 处理 |
|------|------|------|
| 聊天报 401 `AUTH_EXPIRED` / `AUTH_MISSING` | 小浣熊登录态过期或 `auth.json` 不存在 | 打开小浣熊桌面端重新登录；确认 `~/.office-raccoon/agent/config/auth.json` mtime 更新，代理每次请求自动重读 |
| 想确认“用的是谁的账号” | 代理每次请求都读当前用户主目录的桌面端登录态 | `node scripts/setup.mjs --accounts` 看账号(sub) 与有效期；换账号就退出桌面端重登，无需改配置 |
| 报 429 `code 200109` | 账号级临时限制（非官方客户端指纹判定） | 停手。`state/restricted.json` 已写入，等 13 小时自解；确认恢复后 `node scripts/verify.mjs --clear-restricted` |
| 报 400 `org_not_found_error` | 个人账号误发了 `X-Org-Code: personal` | 检查 `server.mjs` 对 `office_identity === "personal"` 的处理（应为空，不发该头） |
| WorkBuddy 模型下拉看不到小浣熊 | 模型未登记或缓存未刷新 | `node scripts/verify.mjs` 看 `models.json` 是否登记；`node scripts/sync-workbuddy-models.mjs` 重跑；仍不行则重开 WorkBuddy 窗口 |
| WorkBuddy 请求报“网络连接失败” | 本地代理没在跑（端口 18770 无监听） | `curl http://127.0.0.1:18770/healthz`；没响应就 `scripts/start.cmd`；再看 `logs/proxy.log` 最近 `chat request accepted` |
| 请求到了代理但上游报错 | wire 头/字段不对 | 看 `logs/proxy.log` 的 `upstream error response` 与 `chat request accepted` 的 `bodyKeys` |
| 新模型不出现 | catalog 缓存 10 分钟 TTL | `curl -H "Authorization: Bearer <localKey>" "http://127.0.0.1:18770/v1/models/info?refresh=1"` 或重启代理 |
| 想换端口 / 换 Key | — | 改 `config.json` 的 `port` / `localKey` → 重启代理 → `node scripts/sync-workbuddy-models.mjs` 重写 `models.json` |

## 两个真实踩过的坑（2027-01-01 实测复盘）

### 1. 个人账号带了 `X-Org-Code: personal` → 400 `org_not_found_error`

桌面端 `auth.json` 里 `office_identity = "personal"` 不是团队代码。修复：`readAuth()` 把 `personal` 归一化成空字符串，`buildUpstreamHeaders` 只在非空时才加 `X-Org-Code`。

### 2. 代理随会话结束被回收 → `ECONNREFUSED 127.0.0.1:18770`

用 `start /B` 从 Bash 工具会话启动的 node 属于会话 Job Object，回合结束被系统回收，端口不再监听。
WorkBuddy 日志实测报错：`code=ECONNREFUSED, message=connect ECONNREFUSED 127.0.0.1:18770`，而代理日志里一条请求都没有。

修复：改用 Windows 计划任务启动（`Start-ScheduledTask -TaskName raccoon-office-proxy`），拉起的 node 父进程是 `svchost.exe`（Task Scheduler 服务），脱离会话进程组；`start.cmd` 已改为走计划任务。

## 排错命令

```bash
cd "<安装目录>"
curl -s -m 5 http://127.0.0.1:18770/healthz          # 进程/登录态/熔断/模型数
tail -20 logs/proxy.log | cut -c1-240                 # 最近请求与错误
node scripts/verify.mjs                               # 全量自检（不打上游）
node scripts/verify.mjs --chat --model <MODEL_ID>     # 单发实测，消耗 1 次额度
powershell -NoProfile -Command "Get-ScheduledTask -TaskName raccoon-office-proxy | Format-List"
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Where-Object { \$_.CommandLine -like '*server.mjs*' } | Select-Object ProcessId,ParentProcessId,CommandLine"
```

## 日志字段

`logs/proxy.log` 每行一个 JSON：`ts`、`level`、`message`、`meta`。
关键 message：`raccoon-office-proxy started`、`chat request accepted`、`chat stream finished`、`chat completed (aggregated)`、`upstream error response`、`upstream account restricted (200109); local circuit opened`。
`meta.bodyKeys` 记录客户端请求体顶层键名（不含内容），用于确认 WorkBuddy 实际发了哪些字段。
