# 小浣熊（商汤 Raccoon Office）接入 WorkBuddy — 交付说明

> 实测时间：2027-01-01 14:28–14:32（GMT+8）。本机实测通过，非纸面方案。
> 服务目录：`C:/Users/lijiaxing/.workbuddy/skills/raccoon-office-proxy/`
> 当前状态：代理已后台运行（127.0.0.1:18770），9 个小浣熊模型已写入 `C:/Users/lijiaxing/.workbuddy/models.json`，登录自启计划任务已注册。

## 一、现在怎么用

1. WorkBuddy **设置 → 模型 → 自定义模型**，应能看到 9 条 `小浣熊 · sn-...`（无需重启，主进程已自动重载，模型快照从 25 条变为 34 条）。
2. 在聊天输入框的模型下拉里，展开「自定义模型」分组，选择例如：
   - `小浣熊 · sn-deepseek-v4-1-flash-1214-p`
   - `小浣熊 · sn-sensenova-6-9-flash-p`
   - `小浣熊 · sn-glm-5-4-p` / `sn-qwen4-max-p` / `sn-minimax-m4-p` / `sn-kimi-k3-1-pro-p` 等
3. 直接发消息即可；推理/工具调用/非流式测试按钮都走同一个本地代理。

常用命令：

```bash
cd "C:/Users/lijiaxing/.workbuddy/skills/raccoon-office-proxy"
cmd //c start.cmd                              # 后台启动（当前已运行）
node verify.mjs                                # 自检，不打上游
node sync-workbuddy-models.mjs                 # 重写 WorkBuddy models.json（会先备份）
node verify.mjs --chat --model sn-sensenova-6-9-flash-p   # 单发实测，真实消耗 1 次上游额度
cmd //c stop.cmd                               # 停止
node verify.mjs --clear-restricted             # 账号 200109 恢复后清除本地熔断标记
```

## 二、MODIFIED（改动清单）

| 对象 | 路径 | 说明 |
|------|------|------|
| 本地反代服务 | `C:/Users/lijiaxing/.workbuddy/skills/raccoon-office-proxy/server.mjs` | 新增；OpenAI 兼容端点 `/v1/models`、`/v1/chat/completions`、`/healthz`；复刻官方桌面端 wire（v4+v6），不含 `X-Client-Name` |
| 配置 | `.../raccoon-office-proxy/config.json` | 新增；端口 18770、localKey、上游 `https://xiaohuanxiong.com/api/web/llm/v2`、wire 头取值、单并发 + 1200ms 间隔、200109 熔断 13h、排除旧版 `sn-deepseek-v4-1-flash-1017-p` |
| 启动/停止 | `.../raccoon-office-proxy/start.cmd`、`stop.cmd` | 新增；`state/server.pid` 管理 |
| 模型同步 | `.../raccoon-office-proxy/sync-workbuddy-models.mjs` | 新增；调 `/v1/models` → 备份并写 `~/.workbuddy/models.json`，只替换自己管理的条目 |
| 自检 | `.../raccoon-office-proxy/verify.mjs` | 新增；健康/登录态/熔断/模型登记一致性；`--chat` 单发实测；`--clear-restricted` |
| 自启 | `.../raccoon-office-proxy/install-autostart.ps1`、`uninstall-autostart.ps1` | 新增；已注册计划任务 `raccoon-office-proxy`（登录时以当前用户交互运行 `C:\nodejs\node.exe server.mjs`，工作目录为服务目录） |
| 技能文档 | `.../raccoon-office-proxy/SKILL.md` | 新增；后续会话可自动识别「小浣熊/商汤/SenseNova/反代/200109」场景 |
| WorkBuddy 模型配置 | `C:/Users/lijiaxing/.workbuddy/models.json` | 由 `[]` 改为 9 条小浣熊自定义模型；原文件备份在 `models.json.bak-1798784890684` |
| WorkBuddy 主进程状态 | `logs/main.log` | 06:28:10–06:28:12 实测日志确认：`[CustomModelsProductProvider]` 加载 `~/.workbuddy/models.json`，`snapshot accepted models:34`（此前 25） |

## 三、DIFF（关键差异）

### 1) 调用链

```
WorkBuddy 自定义模型（custom-local:sn-*）
   └─ POST http://127.0.0.1:18770/v1/chat/completions   (Bearer <localKey>)
        └─ raccoon-office-proxy 重写请求头/请求体
             └─ POST https://xiaohuanxiong.com/api/web/llm/v2/chat/completions
                  Authorization: Bearer <~/.office-raccoon/agent/config/auth.json access_token>
```

### 2) 代理对上游做的关键改写

| 项 | WorkBuddy 原始请求 | 代理发往小浣熊 |
|----|-------------------|----------------|
| 请求头 | WorkBuddy 自有 UA | `User-Agent: AsyncOpenAI/Python 2.8.0` + `X-Stainless-*` 全套 + `X-Client-Platform/Version/OS-Version/Channel`；**不发 `X-Client-Name`** |
| 组织码 | — | 仅当 `office_identity` 不是 `personal` 才发 `X-Org-Code`（个人账号发了会 400 `org_not_found_error`，已实测踩坑并修正） |
| 会话 ID | — | `X-RACCOON-Session-ID` 按会话键（`user`/`metadata.session_id`/首条 user 消息指纹）映射稳定 UUID；`X-RACCOON-Turn-ID` 每请求新 UUID |
| 思考档位 | `reasoning_effort` / `thinking` | 顶层 `raccoon_thinking_level`（映射到该模型 catalog 档位；关闭/未指定则省略字段；**不发**嵌套 `extra_body`/`thinking`） |
| 流式 | `stream` 可能为 false | 上游恒 `stream:true` + `stream_options:{include_usage:true}`；客户端 `stream:false` 时由代理聚合为 `chat.completion` |
| 工具 | `tools` | 清洗后放顶层 `tools` / `tool_choice`（实测模型正确返回 `tool_calls`） |
| 消息 | 可能带私有字段 | 只保留 `role/content/tool_calls/tool_call_id/name` |

### 3) `~/.workbuddy/models.json` 条目结构（9 条之一）

```json
{
  "id": "sn-sensenova-6-9-flash-p",
  "name": "小浣熊 · sn-sensenova-6-9-flash-p",
  "vendor": "小浣熊 (Raccoon Office)",
  "url": "http://127.0.0.1:18770/v1/chat/completions",
  "apiKey": "<config.json 的 localKey>",
  "supportsToolCall": true,
  "supportsImages": true,
  "supportsReasoning": true,
  "useCustomProtocol": false,
  "maxInputTokens": 512000,
  "maxOutputTokens": 100000,
  "reasoning": { "defaultEffort": "medium", "supportedEfforts": ["low", "medium", "high", "max"] }
}
```

模型清单：`sn-sensenova-6-9-flash-p`、`sn-sensenova-6-8-flash-lite-p`、`sn-deepseek-v4-1-flash-1214-p`、`sn-minimax-m4-p`、`sn-glm-5-3-flash-p`、`sn-glm-5-4-p`、`sn-qwen4-max-p`、`sn-kimi-k3-2-flash-p`、`sn-kimi-k3-1-pro-p`。

## 四、VERIFICATION（实测记录）

| 项 | 结果 |
|----|------|
| 代理健康 | `GET /healthz` → `ok:true`，pid 23880，`auth.ok:true`，access_token 过期时间 `2027-01-14T06:54:00Z`，`restricted:null` |
| 模型目录 | `GET /v1/models` → 9 个可见模型（上游 catalog 10 个 visible，排除旧版 `sn-deepseek-v4-1-flash-1017-p`） |
| 流式单发 | `verify.mjs --chat --model sn-sensenova-6-9-flash-p` → HTTP 200 SSE，正文「1+1=2。」，usage `{prompt:53, completion:7, total:60}`，耗时 3108ms（首字 2806ms） |
| 非流式 + 工具 + 思考档位 | `stream:false` + `reasoning_effort:"high"` + `tools:[get_time]` → 聚合返回 `finish_reason:"tool_calls"`，`tool_calls[0].function.name="get_time"`、`arguments="{\"tz\": \"Asia/Shanghai\"}"`，`reasoning_content` 22 tokens；日志确认 `thinkingLevel:"level_3"` |
| 请求体检查 | `logs/proxy.log`：`chat request accepted` 记录 `bodyKeys`、`thinking`、`tools`、`messages`，无 token/正文泄露；`chat stream finished status:200` |
| 踩坑回归 | 首次单发 400 `org_not_found_error`（因 `auth.json` 的 `office_identity="personal"` 被当组织码发出）；改为个人账号不发 `X-Org-Code` 后 200 |
| 200109 状态 | 全程 **未命中** `200109`；`state/restricted.json` 不存在 |
| WorkBuddy 侧加载 | `logs/main.log` 06:28:10→06:28:12：`[CustomModelsProductProvider]` 读取 `~/.workbuddy/models.json`，`snapshot accepted models:34`（写前 25），说明 9 条已被主进程接纳 |
| WorkBuddy 实聊验证 | **NOT RUN**（需要你在界面里把模型切到 `小浣熊 · sn-deepseek-v4-1-flash-1214-p` 发一条消息；发完后 `logs/proxy.log` 会出现对应 `chat request accepted` / `chat stream finished` 记录） |
| 登录自启任务 | `schtasks /Query /TN raccoon-office-proxy` → 已注册并启用，登录时触发，动作 `C:\nodejs\node.exe server.mjs`，起始于服务目录 |

## 五、ROLLBACK（回滚）

```bash
cd "C:/Users/lijiaxing/.workbuddy/skills/raccoon-office-proxy"

# 1) 停代理 + 取消自启
cmd //c stop.cmd
powershell.exe -NoProfile -ExecutionPolicy Bypass -File uninstall-autostart.ps1

# 2) 从 WorkBuddy models.json 只移除小浣熊条目（保留其它自定义模型，自动备份）
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.workbuddy/models.json';const a=JSON.parse(fs.readFileSync(p,'utf8'));const keep=a.filter(m=>!String(m.vendor||'').startsWith('小浣熊'));fs.copyFileSync(p,p+'.bak-'+Date.now());fs.writeFileSync(p,JSON.stringify(keep,null,2))"

# 3) 如需完全恢复初始空配置（仅当没有其它自定义模型时）
cp "C:/Users/lijiaxing/.workbuddy/models.json.bak-1798784890684" "C:/Users/lijiaxing/.workbuddy/models.json"

# 4) 可选：删除服务目录（单目录，无递归通配）
#    确认代理已停且不再需要后，手工删除 C:/Users/lijiaxing/.workbuddy/skills/raccoon-office-proxy
```

## 六、注意

- **不要**把 WorkBuddy 直接指向 `https://xiaohuanxiong.com/api/web/llm/v2/chat/completions`：WorkBuddy 的请求头/请求体会暴露非官方客户端指纹，触发 `429 + code 200109`（账号级临时限制，约 13 小时自动解除，期间官方 App 同样受限）。必须走本地代理。
- 登录态（`~/.office-raccoon/agent/config/auth.json`）只有 access_token、没有 refresh_token，**2027-01-14 06:54 UTC 过期**；到期前打开小浣熊桌面端重新登录即可，代理每次请求自动重读，无需重启。
- 上游请求已串行化（单并发 + 1200ms 最小间隔）；不要并发压测。若某次命中 200109，代理会写 `state/restricted.json` 自动熔断 13 小时，期间不再打上游。

## 七、追加排查记录（2027-01-01 14:45–14:50，针对“网络连接失败”反馈）

- **根因**：上一回合用 `start /B` 启动的代理（pid 23880）随会话 Job Object 被回收，端口 18770 没有监听。WorkBuddy CLI 日志实测报错：
  - `logs/2027-01-01/白鸽源码-去卡密验证-20261224__264555c9dfcfff659a8a1d176315cc3a.log`：`code=ECONNREFUSED, message=connect ECONNREFUSED 127.0.0.1:18770`
  - 同一批日志显示 WorkBuddy 选的模型是 `custom-local:sn-sensenova-6-9-flash-p`，请求地址 `http://127.0.0.1:18770/v1/chat/completions`，网络走向 `DIRECT`（没有走 VPN/系统代理），模型登记与路由本身正常。
- **已修复**：
  - 改用计划任务启动代理：新进程 pid **8612**，父进程是 `svchost.exe`（Task Scheduler 服务），脱离会话进程组，回合结束后不会被回收，登录自启仍然有效。
  - `start.cmd` 已重写：以后运行它也走计划任务启动，并打印 `/healthz` 结果。
  - 新增 `open-raccoon.cmd`：一键确保代理在线 + 打开小浣熊桌面端登录窗口。
- **小浣熊在哪里登录**（不需要在 WorkBuddy 里登录）：
  - 桌面「商汤小浣熊」（`C:\Users\Public\Desktop\商汤小浣熊.lnk`），或开始菜单「商汤小浣熊」，或主程序 `C:\Program Files\@raccoonoffice-desktop\商汤小浣熊.exe`。
  - 你机器上的商汤小浣熊桌面端**现在正在运行**（主进程 PID 25696，可能在任务栏/托盘里），且**已处于登录状态**：WorkBuddy 读的就是它已有的 `access_token`，有效期到 **2027-01-14 14:54（北京时间）**，当前不需要重新登录。想换账号或刷新有效期时，在那个窗口里退出重登/扫码即可。
- **现在操作**：回到 WorkBuddy 那条会话，确认右下角是 `小浣熊 · sn-sensenova-6-9-flash-p`，**新发一条消息**（原来那条报错不会自动重发）。


## 八、技能包（2027-01-01 15:20–15:40）

已把整套接入封装成可分发技能包 `raccoon-office-proxy`，位于工作区 `raccoon-office-proxy/`，并打成 `raccoon-office-proxy.zip`。

**布局**

```
raccoon-office-proxy/
├── SKILL.md                      # name/description/description_zh/description_en/version/agent_created
├── scripts/
│   ├── setup.mjs                 # 安装器（复制 + 生成配置 + 自启/启动）
│   ├── server.mjs                # 代理本体
│   ├── verify.mjs                # 自检
│   ├── sync-workbuddy-models.mjs # 模型登记
│   ├── start.cmd / stop.cmd / open-raccoon.cmd
│   ├── install-autostart.ps1 / uninstall-autostart.ps1
│   └── normalize_encoding.py     # 换行/编码归一
├── references/                   # wire.md、troubleshooting.md
└── assets/config.example.json    # 配置模板（localKey 占位符）
```

**已做的兼容处理**：三个 Node 脚本与 bat 都做了布局兼容——`config.json` 与脚本同目录用脚本目录，否则向上取一层作为根目录。所以旧平铺布局与新 `scripts/` 布局都能跑。

**线上目录已迁移**：`~/.workbuddy/skills/raccoon-office-proxy/` 现在是纯 `scripts/` 布局（旧的平铺脚本已删除），计划任务已重新注册为 `C:/nodejs/node.exe scripts/server.mjs`（工作目录=技能根目录），代理 pid 10228 由计划任务拉起，`verify.mjs` 全绿，单发实测返回「1+1=2。」。

**安装命令（换机器时）**

```bash
cd "C:/Users/lijiaxing/WorkBuddy/2027-01-01-14-11-45/raccoon-office-proxy"
node scripts/setup.mjs --autostart --start
cd "C:/Users/lijiaxing/.workbuddy/skills/raccoon-office-proxy"
node scripts/sync-workbuddy-models.mjs
node scripts/verify.mjs
```

**备份**：改造前的完整线上目录备份在 `C:/Users/lijiaxing/.workbuddy/skill-backups/raccoon-office-proxy-20270101-151813/`。

**zip 不含**：`config.json`（真实 localKey）、`logs/`、`state/`、登录态。已验证 zip 内无真实密钥字符串。


## 九、账号无关化（2027-01-01 15:49–16:00）

需求：技能包要让别人登录他自己的小浣熊账号，用他自己的账号反代。

- 结论：代理本身已账号无关——`readAuth()` 每次请求实时读 `~/.office-raccoon/agent/config/auth.json`，不缓存 token 到配置里。
- 发现并修掉 6 处硬编码本机用户路径：
  - `assets/config.example.json` 的 `authFile` 改为占位符 `REPLACE_WITH_CURRENT_USER_HOME/...`，由 `setup.mjs` 按 `os.homedir()` 填充，并检查占位符是否残留；
  - `SKILL.md` / `references/troubleshooting.md` 的 `C:/Users/lijiaxing/...` 改为 `<安装目录>`；
  - `server.mjs` 的 `AUTH_MISSING` 提示带上解析后的 `authFile` 路径。
- 新增 `node scripts/setup.mjs --accounts`：解析 JWT payload 显示账号(sub)（打码）、`office_identity`、有效期；换账号直接在小浣熊桌面端退出重登，无需改配置。
- 验证：`HOME=<tmp>` 下全新安装，`authFile` 解析到该用户主目录；zip 内无 `lijiaxing`、无密钥、无真实 `config.json`。

## 十、倍率显示修复（2027-01-01 16:01–16:15）

问题：反代的小浣熊模型在 WorkBuddy 里不显示倍率。

- 根因：上游 `model_catalog` 每个模型带 `billing_multiplier` / `billing_effective_multiplier` / `billing_status` / `billing_status_note` / `billing_discounts`，代理 `normalizeCatalog` 只保留了 model/context/thinking，把计费字段丢了。
- 修复：
  - `server.mjs`：`normalizeCatalog` 新增 `billing` 对象（category / multiplier / effectiveMultiplier / status / note / discounts）；`/v1/models` 响应加 `billing` 字段。
  - `sync-workbuddy-models.mjs`：`toWorkBuddyModel` 把生效倍率写成 WorkBuddy 的 `credits` 字段（`x0.40` 形式）。
  - WorkBuddy 模型选择器「消耗速度 · 倍率」读的就是 `credits` 字段（文案 `chatInput.modelSelector.credits`，单位「倍率」），不是靠模型名。
  - `SKILL.md` 新增 3.5 节、`references/wire.md` 新增「计费倍率」节。
- 实测（`/v1/models` 9/9 模型带 `billing`，`models.json` 已写入 `credits`）：

| 模型 | 原价 | 生效 | 状态 |
|---|---|---|---|
| sn-sensenova-6-9-flash-p | 0.5 | 0 | 限时免费 |
| sn-deepseek-v4-1-flash-1214-p | 0.5 | 0.4 | 限时折扣 |
| sn-minimax-m4-p | 1 | 0.6 | 限时折扣 |
| sn-glm-5-3-flash-p | 0.2 | 0.2 | 正常 |
| sn-glm-5-4-p | 1 | 1 | 正常 |
| sn-qwen4-max-p | 0.75 | 0.75 | 正常 |
| sn-kimi-k3-2-flash-p | 0.5 | 0.4 | 限时折扣 |
| sn-kimi-k3-1-pro-p | 1 | 1 | 正常 |

- 代理重启（pid 11708，计划任务拉起）后 `verify.mjs` 全绿；`raccoon-office-proxy.zip` 重新打包为 39,964 字节（含 `billing` / `credits`）；旧的 `workbuddy反代小浣熊.zip` 已删除。


## 十一、GitHub 仓库（2027-01-01 17:00–17:10）

- 仓库：`https://github.com/lojox/raccoon-office-proxy`（Public）
- 分支：`master`；最新 commit `4b6a468`（Phase 2: 添加 README 项目说明），首 commit `20492fa`（Phase 1: 小浣熊反代接入 WorkBuddy 技能包（v2.0.0））
- 推送方式：本地 `git init` + `git push -u origin master`（`gh` CLI 登录态失效，改用 git 凭据）
- 纳入仓库的文件（17 个）：`.gitignore`、`README.md`、`raccoon-office-proxy/` 下 14 个技能包文件、`小浣熊接入WorkBuddy-交付说明.md`
- 未纳入（`.gitignore` 排除）：`_wb_asar/`（103M）、`_wb_chunks/`（86M）、`*.zip`、`config.json`、`logs/`、`state/`、`.workbuddy/`
- 仓库描述已设置：「把商汤小浣熊（Raccoon Office / SenseNova）桌面端账号通过本地 OpenAI 兼容反代接入 WorkBuddy 自定义模型，含 wire 复刻、倍率显示与 200109 熔断防护。」
- topics 已设置：`nodejs`、`openai-proxy`、`raccoon-office`、`sensenova`、`workbuddy`、`xiaohuanxiong`
- 注：`gh api` 需带 `HTTPS_PROXY=http://127.0.0.1:6666` 才能通（默认代理会 EOF）


## 十二、模型卡死修复（2027-01-01 23:40–23:50）

问题：WorkBuddy 一直显示「等待模型响应 / 已处理 15m21s」，但 `/healthz` 全绿、登录态正常、额度没断。

- 根因：本地反代（`127.0.0.1:18770`）的**单并发请求队列被一个永不 settle 的上游请求锁死**。三条叠加：
  1. `enqueueUpstream` 是串行链，前一个 task 不 settle，后面全部排队不动；
  2. 流式分支 `upRes.on('error', () => res.destroy())` 只销毁响应、不 `resolve()`，只有 `upRes.on('end')` 才 resolve；
  3. `upstreamReq.setTimeout(20_000, () => {})` 是空壳回调，紧接着 `socket.setTimeout(0)` 把超时整个关掉。
- 旁证：`Get-NetTCPConnection` 显示代理只有 `127.0.0.1:18770` 监听 + 一条 WorkBuddy 的 established，**没有任何到上游 443 的出向连接** —— 请求根本没发出去，堵在队列里。
- 修复（`scripts/server.mjs`，45919 → 48629 字节，备份 `server.mjs.bak`）：
  - `enqueueUpstream` 给每个 task 套 `Promise.race([task, watchdog])`，`queueMaxMs` 到点强制放行并记 `upstream task watchdog fired`；
  - `res.on('close')` 的 `destroy()` 带上 error 参数；
  - `handleChat` 引入幂等 `finish()` 收口，所有出口（`error`/`aborted`/`close`/`end`）都走到它；
  - 删掉空壳超时，改为 `firstByteMs`（连接/首包）+ `idleMs`（响应头到达后的空闲）真销毁。
- `config.json` 新增 `timeouts: { firstByteMs: 120000, idleMs: 180000, queueMaxMs: 900000 }`；`assets/config.example.json` 模板同步补上。
- 立即恢复：`stop.cmd` → `start.cmd`，pid 11708 → 12480（当前 pid 3732）。
- 验证：沙箱复现超时路径（端口 18779、上游黑洞 `192.0.2.1`、`firstByteMs=3000`）两个请求各自 502、队列不锁死；生产实例 `node --check` exit 0、`verify.mjs` 全绿、日志持续 200。
- 文档：复盘全文放进 `raccoon-office-proxy/references/model-hang-fix.md`；`SKILL.md` 硬约束新增 8/9/10 三条，排错速查新增「模型卡死」一行。


## 十三、进程看门狗（2027-01-01 23:50–23:57）

补丁解决了「队列卡死」，但没解决「进程被杀掉就没人管」——登录自启任务 `raccoon-office-proxy` 只有登录触发、没有失败重启策略，进程一死端口就一直是死的。

- 新增 `raccoon-office-proxy/scripts/watchdog.ps1`（纯 ASCII，避免 PS 5.1 按 ANSI 读 `.ps1` 时中文注释吃掉换行）：探 `/healthz`（4 秒超时），通就退出不写日志；不通则写 `logs/watchdog.log` → 任务状态 Running 但端口不通则 `Stop-ScheduledTask` → 按 `state/server.pid` 强杀僵死的 `server.mjs` → `Start-ScheduledTask -TaskName 'raccoon-office-proxy'`（任务不存在则直接 node 兜底）→ 最多等 25 秒确认恢复。
- 新增 `install-watchdog.ps1` / `uninstall-watchdog.ps1`：注册 / 删除计划任务 `raccoon-office-proxy-watchdog`（`-Once` + 每 2 分钟重复、持续 9999 天、`-WindowStyle Hidden`、`MultipleInstances IgnoreNew`、超时 2 分钟）。
- `setup.mjs`：`RUNTIME_FILES` 增加三个 watchdog 文件；新增 `--watchdog` 开关（安装时一并注册看门狗）。
- 文档：`SKILL.md` 文件地图加 watchdog 两行、硬约束新增第 11 条、日常命令加注册/移除命令；`README.md` 特性、安装、目录结构、排错、回滚都补上看门狗；`references/model-hang-fix.md` 已同步为最新全文（含第六节进程看门狗）。
- 实测：健康时手工跑退出码 0 不写日志；手工 kill 代理后触发看门狗任务，2 秒后 `/healthz` 恢复、新 pid 33912，`logs/watchdog.log` 记下 `healthz DOWN → recovery start` + `recovered: healthz ok`；到点自动触发 `LastRunTime=23:57:57`、`LastTaskResult=0`、`NextRunTime=23:59:59`。
- 仍未覆盖：看门狗只看「进程活没活」，不看队列是否卡死（队列卡死由 `queueMaxMs` 900 秒兜底）；要更早发现需给 `/healthz` 加队列深度 / 最近一次上游完成时间。
