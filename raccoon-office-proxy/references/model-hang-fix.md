# WorkBuddy 模型卡死修复复盘

- 日期：2027-01-01（UTC+8）
- 现象：WorkBuddy 一直显示「等待模型响应 / 已处理 15m21s」，但模型接口和账号看起来都正常
- 结论：**模型没坏、额度没断**，是本地小浣熊反代（`raccoon-office-proxy`，`127.0.0.1:18770`）的单并发请求队列被一个永不 settle 的上游请求锁死
- 修复：重启代理恢复 + 给 `server.mjs` 打补丁（超时、错误收口、队列看门狗）

---

## 一、定位过程

### 1. 先确认「不是模型的问题」

| 检查项 | 结果 |
|---|---|
| `GET /healthz` | `ok:true`，pid 11708，auth 过期时间 2027-01-14，`restricted:null`，10 个可见模型 |
| 进程存活 | pid 11708 存活 |
| WorkBuddy 进程 | pid 28276，与 `127.0.0.1:18770` 有一条 established 连接 |

健康检查全绿，所以不是登录态、不是熔断、不是额度。

### 2. 日志里找到断点

`logs/proxy.log` 时间线（UTC）：

```
13:36:42.144Z  chat stream finished   status 200  ms 6119      ← 最后一条成功的
13:36:42.661Z  chat request accepted  messages 326
13:36:55.xxxZ  chat request accepted  messages 328
13:56:58.xxxZ  chat request accepted
14:02:01.xxxZ  chat request accepted
14:07:05.xxxZ  chat request accepted
14:12:09.xxxZ  chat request accepted
14:16:21.xxxZ  chat request accepted
14:35:08.770Z  chat request accepted  messages 331            ← 截图里「15m21s」那次
```

**8 条 accepted，0 条 finished，0 条 error。** 请求进来了，却没有任何一条有下文。

### 3. 关键旁证：代理没有出向连接

```
Get-NetTCPConnection -OwningProcess 11708
```

只有 `127.0.0.1:18770` 的监听和一条到 WorkBuddy 的 established，**没有任何到 `180.184.181.237:443` 的出向连接**。

→ 说明请求不是「发出去卡住」，而是**根本没发出去**，堵在队列里。

### 4. 读代码锁定根因

`scripts/server.mjs`：

- `enqueueUpstream()`（第 554–573 行）：`queueTail` 串行链，前一个 task 不 settle，后面全部排队不动 —— **单并发队列**。
- 流式分支（第 851–868 行）：`upRes.on('error', () => res.destroy())` 只销毁响应、**不调用 `resolve()`**，只有 `upRes.on('end')` 才 resolve。上游中途断开 / 客户端 abort 时 promise 永久悬挂。
- 第 921–926 行超时是空壳：`upstreamReq.setTimeout(20_000, () => {})` 回调什么都不做，紧接着 `socket.setTimeout(0)` 又把超时整个关掉 —— 连「20 秒后失败」都不会发生。
- `res.on('close')` 里 `upstreamReq?.destroy()` **不带 error 参数**，Node 的 ClientRequest 在这种情况下不一定触发 `'error'` 事件，promise 同样不 settle。

三条叠加 = 一个请求挂掉就把整个队列永久锁死，且健康检查完全看不出来。

---

## 二、修复

### 1. 立即恢复（已完成）

```
stop.cmd → start.cmd
pid 11708 → 12480
```

重启后 WorkBuddy 自动重连重发，日志恢复：

```
15:00:05 finished 200 ms 6281
15:00:23 finished 200 ms 17364
15:00:30 finished 200 ms 6272
15:01:26 finished 200 ms 10268
15:01:33 finished 200 ms 6647
```

messages 331 → 343，出向 443 连接建立，会话状态回到 `PHASE_WORKING`。

### 2. 根治补丁

文件：`~/.workbuddy/skills/raccoon-office-proxy/scripts/server.mjs`
备份：同目录 `server.mjs.bak`（45919 → 48629 字节）

| # | 位置 | 改动 |
|---|---|---|
| 1 | `enqueueUpstream` | 每个 task 套 `Promise.race([task, watchdog])`，`queueMaxMs` 到点强制放行并记 `upstream task watchdog fired`，队列不可能再被永久锁死 |
| 2 | `res.on('close')` | `upstreamReq.destroy()` → `destroy(new Error('client closed'))`，保证触发 `'error'` |
| 3 | `handleChat` 的 promise | 引入 `settled/finish()` 幂等收口，所有出口统一走 `finish()`；`clientClosed` 时直接 finish 不发上游 |
| 4 | 流式分支 | 补 `upRes` 的 `aborted` / `close` / `error` 全部 `finish()`，不再只挂 `end` |
| 5 | 非流式聚合 + 非 2xx 分支 | 同样补 `aborted` / `close` → `finish()`，中断时回 502 而不是让客户端干等 |
| 6 | 超时 | 删掉空壳 `setTimeout(20_000, 空回调)` + `socket.setTimeout(0)`；改为连接/首包 `firstByteMs` 真销毁、响应头到达后切 `idleMs` 空闲超时 |

`config.json` 新增（代码里有默认值，可缺省）：

```json
"timeouts": { "firstByteMs": 120000, "idleMs": 180000, "queueMaxMs": 900000 }
```

---

## 三、验证

### ① 沙箱复现超时路径

临时实例，端口 18779，上游指向黑洞 `192.0.2.1`，`firstByteMs=3000`：

```
req1 HTTP 502 in 10.11s
req2 HTTP 502 in 10.03s
upstream first-byte timeout ms=3000
upstream transport error "upstream first-byte timeout"
```

两个请求各自独立失败并返回 502，**队列没有被锁死** —— 正是原 bug 的场景。测试实例已 kill、临时目录已删。

### ② 生产实例

```
node --check server.mjs     → exit 0
verify.mjs                  → 健康检查 / models / WorkBuddy models.json 全部 [OK]，结论：自检通过
日志                        → 15:21:37 200 ms 10277
                              15:21:42 200 ms 5122
                              15:26:29 200 ms 16870
                              15:27:06 200 ms 5621
```

代理 pid 22612，WorkBuddy 持续正常出流。

---

## 四、回滚

```
copy server.mjs.bak server.mjs
stop.cmd && start.cmd
```

---

## 五、经验

1. **单并发队列必须有兜底看门狗**：任何 task 不 settle 就是全链路雪崩，promise 里每条出口（含 error/aborted/close）都要收口。
2. **`destroy()` 不带 error 不会触发 `'error'`**：ClientRequest/IncomingMessage 都是这样。
3. **空回调的 `setTimeout` 等于没有超时**：`socket.setTimeout(0)` 还会把已有的超时关掉。
4. **`/healthz` 只看进程和登录态，不看队列状态**：看起来全绿的时候队列可能已经死了。健康检查里可以再加一个「最近一次上游完成时间 / 队列深度」。

---

## 六、进程看门狗（2027-01-01 晚补充）

补丁解决了「队列卡死」，但没解决「进程被杀掉就没人管」——代理计划任务 `raccoon-office-proxy` 只有登录触发、没有失败重启策略，进程一死就一直是死的（`lastResult=3221225786`）。

### 1. 脚本

`~/.workbuddy/skills/raccoon-office-proxy/scripts/watchdog.ps1`

逻辑：

1. `GET http://127.0.0.1:18770/healthz`（4 秒超时），通 → 直接退出，不写日志；
2. 不通 → 写 `logs/watchdog.log`；
3. 任务状态是 Running 但端口不通 = 僵死进程 → `Stop-ScheduledTask` 停掉；
4. `state/server.pid` 指向的 `server.mjs` 进程还活着 → 按 PID 强杀；
5. `Start-ScheduledTask -TaskName 'raccoon-office-proxy'`（任务不存在则直接 `node scripts\server.mjs` 兜底）；
6. 最多等 25 秒确认恢复，成功记 `recovered: healthz ok`，失败退出码 1。

> 注意：脚本注释一律写成 ASCII。Windows PowerShell 5.1 按 ANSI 读 `.ps1`，UTF-8 中文注释在 GBK 解码下会把换行吃掉，导致花括号配对错乱、直接解析失败（已踩过）。

### 2. 计划任务

任务名 `raccoon-office-proxy-watchdog`，注册命令：

```powershell
$psExe  = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $psExe -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\Users\lijiaxing\.workbuddy\skills\raccoon-office-proxy\scripts\watchdog.ps1"' -WorkingDirectory 'C:\Users\lijiaxing\.workbuddy\skills\raccoon-office-proxy'
$trigger  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 9999)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'raccoon-office-proxy-watchdog' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force
```

- 触发：`-Once` + 每 2 分钟重复，持续 9999 天（等价于长期有效）
- 隐藏窗口：`-WindowStyle Hidden`，不会弹黑框
- 不并发：`MultipleInstances IgnoreNew`
- 超时：2 分钟（脚本自身最长约 35 秒）

### 3. 验证

| 场景 | 结果 |
|---|---|
| 代理健康时手工跑 | 退出码 0，不写日志 |
| 手工杀进程（kill pid 3732）后触发看门狗任务 | 2 秒后 `healthz` 恢复，新 pid 33912，`watchdog.log` 记下 `healthz DOWN → recovery start` + `recovered: healthz ok` |
| 到点自动触发 | `LastRunTime=23:51:51`，`LastTaskResult=0`，`NextRunTime=23:53:53` |

### 4. 运维

```powershell
Get-ScheduledTaskInfo -TaskName 'raccoon-office-proxy-watchdog'   # 看最近一次运行
Get-Content "$env:USERPROFILE\.workbuddy\skills\raccoon-office-proxy\logs\watchdog.log" -Tail 20
Stop-ScheduledTask -TaskName 'raccoon-office-proxy-watchdog'     # 临时停用
Unregister-ScheduledTask -TaskName 'raccoon-office-proxy-watchdog' -Confirm:$false   # 彻底移除
```

### 5. 仍未覆盖

看门狗只看「进程活没活」，**不看队列是否卡死**。队列卡死属于补丁覆盖的范围（`queueMaxMs` 900 秒后强制放行）；如果以后要更早发现，需要给 `/healthz` 加队列深度 / 最近一次上游完成时间，再看门狗据此判定。
