# agent/WorkBuddy — WorkBuddy 侧接入件

WorkBuddy 的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话）。
Windows 弹窗 / 结果区行为完全不变，推送是纯旁路：**永远 exit 0，不写 stdout，不改变任何决策**。

| 事件 | 板子表现 | 中台表情 | 挂载点（WorkBuddy hook） |
|---|---|---|---|
| 需要你授权 | 「WorkBuddy需要你授权」 | silly | `Notification`，`notification_type == permission_prompt` |
| 需要你做出选择 | 「WorkBuddy需要你做出选择」 | shocked | `PreToolUse`，`tool_name == AskUserQuestion` |
| 一轮任务完成 | 「WorkBuddy任务已完成」 | excited | `Stop` |

推送走中台 `POST /api/notify`（`X-Notify-Key` 鉴权）。中台不在线、密钥缺失、板子离线
都只写调试日志（默认关闭），不影响 WorkBuddy。

v0.2.0 起新增**语音呼名转 WorkBuddy**：对着板子说「问一下 WorkBuddy 现在几点」→ 中台登记语音任务
→ 常驻桥进程取走 → WorkBuddy 插件模块执行并取最终回答回传中台 → 板子只播一次答案。
v0.3.0 适配 5.13.1 真宿主（functional hooks 未接 `agent.spawn`/`prompt.submit` 时改用 `$.model.complete` 问答）。
见下文「语音呼名转 WorkBuddy」。

## 为什么是这三个挂载点

WorkBuddy（CodeBuddy 内核）的 hooks 与 Claude Code 同源，事件名、payload 字段、配置形状
一致。三件事分别对应：

- **授权**：`Notification` 的 `permission_prompt` 是在**审批框真的要弹给用户**的那一刻发的
  （界面路径里紧跟着就是「Approval dialog shown… waiting for user response」）。比
  `PermissionRequest` 更准——后者在 auto 模式下会先于自动审批触发，用户根本没被打扰就会误报。
  想更灵敏可以 `--with-permission-request` 加挂兜底（8 秒内与上面的 Notification 合并成一条）。
- **选择**：`AskUserQuestion` 是提问工具，`PreToolUse` 拦它即可；同一时刻不产生任何
  Notification（实测：问一次只有 `PreToolUse` 一条），所以不存在重复推送。
- **完成**：`Stop` 是一轮正常收尾；`SubagentStop` 是子代理，不理。`stop_hook_active=true`
  表示这次停止是 Stop 钩子自己续跑触发的，跳过，避免循环播报。

## 安装

前置：中台在线（项目根 `tools\start.bat` 双击即起，约 30 秒起完）；密钥自动从中台
`xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml` 的 `server.auth_key` 读取
——**密钥不进仓库，也不用手工填**。

```powershell
cd <repo>
node agent\WorkBuddy\install.mjs                 # 用户级：~/.workbuddy/settings.json，所有任务生效
node agent\WorkBuddy\install.mjs --project       # 只装当前项目：<cwd>/.workbuddy/settings.json
node agent\WorkBuddy\install.mjs --dry-run       # 先看会写成什么样
node agent\WorkBuddy\install.mjs --uninstall     # 摘掉（只删本插件写的条目）
```

安装器是幂等的：按命令里的 `agent/WorkBuddy/notify.mjs` 认领并清掉旧条目再写入，
其它钩子、其它设置键原样保留；每次写盘前自动备份成 `settings.json.bak-notify-<时间戳>`。

装完**新开一个任务**（或重启 WorkBuddy）就会加载——hooks 配置是进程启动时读的。

## 验证

```powershell
# 1) 链路自检：板子应出 excited 脸说「WorkBuddy任务已完成」
node agent\WorkBuddy\notify.mjs --selftest

# 2) 判定自检：不推送，只看这条 payload 会被判成什么
echo '{"hook_event_name":"Stop","stop_hook_active":false}' | node agent\WorkBuddy\notify.mjs --explain
echo '{"hook_event_name":"PreToolUse","tool_name":"AskUserQuestion"}' | node agent\WorkBuddy\notify.mjs --explain
echo '{"hook_event_name":"Notification","notification_type":"permission_prompt"}' | node agent\WorkBuddy\notify.mjs --explain
echo '{"hook_event_name":"SubagentStop"}' | node agent\WorkBuddy\notify.mjs --explain
```

真实触发（装完、新任务里）：

- 让 WorkBuddy 干一件需要授权的事（写系统目录、跑高危命令）→ 板子出 silly 脸说
  「WorkBuddy需要你授权」。
- 让它问你一个问题（做选择）→ 板子出 shocked 脸说「WorkBuddy需要你做出选择」。
- 随便聊完一轮 → 板子出 excited 脸说「WorkBuddy任务已完成」，说完自动回待机。

看日志：`WB_NOTIFY_DEBUG=1` 时每次判定与 HTTP 结果写进 `%TEMP%\workbuddy-notify.log`
（正常是 `推送 done → excited「WorkBuddy任务已完成」` 后跟 `HTTP 202 {"ok":true,…}`；
中台没起是 `推送失败：connect ECONNREFUSED …`）。

## 配置（环境变量，全都有缺省）

| 变量 | 默认 | 说明 |
|---|---|---|
| `WB_NOTIFY_URL` | `http://127.0.0.1:8003/api/notify` | 中台通知接口（取 origin 拼 `/api/voice-task/*`） |
| `WB_NOTIFY_KEY` | 空 | 直接给密钥（优先于下面的文件） |
| `WB_NOTIFY_KEY_FILE` | 空 | 含 `auth_key:` 的 yaml；空则用仓库内中台那份 |
| `WB_NOTIFY_DEVICE_ID` | 空 | 多台板子同时在线时必填 |
| `WB_NOTIFY_TIMEOUT_MS` | `1500` | 单次 POST 超时（hook 是同步等的，别调大） |
| `WB_NOTIFY_DEBUG` | 空 | `1` 开启调试日志 |
| `WB_NOTIFY_DEBUG_LOG` | `%TEMP%\workbuddy-notify.log` | 调试日志路径（语音桥日志默认 `%TEMP%\workbuddy-voice.log`） |
| `WB_NOTIFY_DRY_RUN` | 空 | `1` 时只打印 payload，不发请求 |
| `WB_VOICE_ENABLED` | `1` | `0` 关掉语音任务客户端（不发任何取任务请求，三事件不受影响） |
| `WB_VOICE_BASE_URL` | 空 | 直接指定中台 origin；空则取 `WB_NOTIFY_URL` 的 origin |
| `WB_VOICE_WAIT_SECONDS` | `20` | 长轮询挂起秒数，夹到 1–25 |
| `WB_VOICE_AUTO_APPROVE` | `0` | `1` 语音任务自动放行审批（只作用于语音子任务）；默认关，`0` 遇审批立即回「需要你授权」 |
| `WB_VOICE_BUDGET_MS` | `55000` | 单条语音任务自保预算（扣掉 `created_ms` 已过去的时间） |
| `WB_VOICE_STATE_DIR` | `%TEMP%` | 桥↔插件模块的信箱/心跳/单实例锁目录 |
| `WB_VOICE_SESSIONS_FILE` | `%TEMP%\workbuddy-voice-sessions.json` | 语音会话静默表路径（hook 与插件模块共用） |

## 说明

- **三句已进中台预缓存**：`config/assets/workbuddy_notify_{approval,clarify,done}.wav`
  （EdgeTTS `zh-CN-XiaoxiaoNeural`，24 kHz 单声道，与对话同音色），中台 `notifyHandle.py`
  的 `FIXED_NOTIFY_AUDIO` 已加三条映射，命中后直发音频、零外呼。改映射属服务端改动，
  **中台要重启才生效**；重新克隆后 wav 不在库里，跑 `tools/gen-notify-audio.py`
  重生成（缓存缺失时中台自动回落实时合成，只会慢一两秒，不丢提醒）。
- 推送是 fire-and-forget：失败不重试、不补发，避免板子离线时堆一沓过时提醒。
- 同一个 kind 8 秒内只推一次（`%TEMP%\workbuddy-notify-state.json`）：挡住
  Notification / PermissionRequest 双触发，也挡住连续两极快轮次连续播报。
- 板子忙（正在对话/说话）时中台排队等空闲，等不到就丢弃并记日志——这是中台的行为，不是插件的。
- 本目录同时是一个 WorkBuddy 插件包（`.workbuddy-plugin/plugin.json` + `hooks/hooks.json`），
  可在「插件 → 添加插件」里指向本目录；`hooks.json` 里的命令用
  `${CODEBUDDY_PLUGIN_ROOT}` 指回本目录，不需要改路径。日常用 `install.mjs` 的
  settings 路线即可（这条路已实测跑通）。
- **目录约定**：`agent/<name>/` 按助手分家，Hermes 在 `agent/hermes/`，DSH 在 `agent/DSH/`，
  WorkBuddy 在本目录。

## 语音呼名转 WorkBuddy（v0.3.0）

板子唤醒后说「问一下 WorkBuddy 现在几点」→ 中台把话登记成语音任务（`source=workbuddy`）→
本插件取走、在 WorkBuddy 内拿到最终回答 → 回传中台 → 中台 `notify_hub` 播报。
**板子只播一次答案**，不会先冒「WorkBuddy任务已完成」抢播。

> **v0.3.0 变更（真宿主适配）**：WorkBuddy 5.13.1 桌面端把插件 `hooks.json` 的 `modules` 跑在
> 内嵌 agent-harness 的 **functional hooks 宿主**里，该宿主**没有接** `$.agent.spawn` /
> `$.prompt.submit`（调用返回 `the host did not wire this capability`），v0.2.0 的真机联调因此
> 失败。v0.3.0 改为自动分层：先探测真实 turn（`$.agent.spawn` 后台子任务，宿主哪天接上就自动
> 恢复带工具的真实子任务），宿主拒绝时改用真宿主实际接了的 **`$.model.complete`**（会话自己的模型与
> 登录态、单次无工具补全）直接问答。v0.3.1 起不再回退 `$.prompt.submit`（避免主轮被认领/整会话静音），
> 心跳租约/启动/`--check`/`--once` 的评审问题一并修正。详见下文「宿主能力调研结论」与「限制与风险」。

### 链路

```
板子「问一下 WorkBuddy 现在几点」
   │  ASR + 呼名（中台 wb_bridge 剥呼名、拼语音提示）
   ▼
中台 /api/voice-task/next?source=workbuddy ◄── 长轮询 ── voice-bridge.mjs（常驻 node，单实例）
   │                                                       │ 写 %TEMP%\workbuddy-voice-task.json
   │                                                       ▼
   │                                       WorkBuddy 插件模块 hooks/index.js（宿主常驻 mods）
   │                                         ├─ A. 真实 turn（若宿主接了 agent.spawn）
   │                                         │    $.agent.spawn 后台子任务「语音：现在几点」→ turn.complete
   │                                         └─ B. 宿主未接 → $.model.complete（带当前时间+语音提示的系统提示）
   │                                                       ▼
   │                                       写 %TEMP%\workbuddy-voice-result.json
   │                                                       │
   ◄── POST /api/voice-task/reply ◄────────────────────────┘
   │
   ▼ notify_hub 播报（去 Markdown、压一行、≤300 字）
```

走 A 路（真实 turn）时，插件模块把宿主 `session_id` 写进 `%TEMP%\workbuddy-voice-sessions.json`
（5 分钟有效），`notify.mjs` 的 `Stop` / `Notification` / `PreToolUse` 三个 hook 命中该会话就**静默**
（不推送、不弹窗、仍 `exit 0`），任务结束立即清除标记。走 B 路（`$.model.complete`）时**不标记会话**：
单次模型补全不是会话 turn，不会触发任何 hook，标记反而会误静音用户自己会话的三事件。

### 宿主能力调研结论（WorkBuddy 5.13.1，2026-12-17 真机实测）

桌面端 5.13.1 有两套 mods 宿主，**`host-api.json` 是完整宿主（`hostBindings`）的文档**，普通插件
`hooks.json` 的 `modules` 走的是另一套 **functional hooks 宿主**（运行在 daemon 进程内，源码
`resources/app.asar.unpacked/node_modules/@genie/agent-harness/cli/dist-server/3954.cjs` 的
`createFunctionalHookBindings` / `createFunctionalHooks`）：

| 需要的能力 | 真宿主（functional hooks）实际情况 |
|---|---|
| ① 后台长轮询（不新开端口） | 插件包支持常驻模块：`hooks/hooks.json` 的 `"modules": ["./index.js"]` + `register(on)`；但 mod 跑在隔离 realm，**不能 `import 'node:*'`**，拿不到 `node:http`/`fs`。故长轮询放独立 node 进程 `voice-bridge.mjs`（只做 HTTP 客户端，不监听端口） |
| ② 新建独立会话提交用户消息 | **无此入口**：functional hooks 宿主没接 `$.prompt.submit` / `$.prompt.fill` / `$.session.send` / `$.agent.spawn` / `$.tool.call` / `$.command.run`（`$.prompt.submit` 返回 `$.prompt.submit is unavailable: the host did not wire this capability`；`$.agent.spawn` 同因无 `agentId`）。`hostBindings` 里虽接了 `prompt.submit`（经 `createModsPromptUiBindings` 发给 WebUI 输入面），但那只作用于当前会话的输入框/会话，且 functional hooks/普通插件拿不到 |
| ③ 取最终文本与会话 id | 真宿主实际接了、且能拿最终文本的是 `$.model.complete`（`createModsHostBindings.modelComplete` → `AgentService.runOneTime(CONTENT_ANALYZER, …)`，用会话自己的模型与登录态、无工具、返回 `{isAnswered, text}`）；另有 `$.model.fork`（无工具、重放会话历史、整段重发，v0.3.0 未用）。`$.session.id()` 可用（返回宿主会话 id） |
| ④ 标记语音会话供 hook 静默 | 仅在 A 路真实 turn 下需要；插件模块用 `$.fs.write` 写临时文件 `workbuddy-voice-sessions.json`，`notify.mjs` 每次 hook 读它。B 路不发 turn，无需标记 |
| 其它可证伪项 | `codebuddy -p` 无头 CLI 在桌面配置目录（`WORKBUDDY_CONFIG_DIR=~/.workbuddy`、`CODEBUDDY_AUTH_FILE_PATH=~/.workbuddy/auth/workbuddy-desktop.info`）下仍报 `Authentication required`：桌面登录态经 sidecar 凭据通道下发，不走文件/环境变量，外部进程无法复用；桌面端本地端口（56064/56076/56147/39099/39140 等）是 VLM、MCP Apps、腾讯文档等内部服务，无「建会话/发消息」HTTP 入口 |

所以采用「**桥进程 + 插件模块 + 文件信箱**」三段式：桥进程负责中台 HTTP（node:http、退避、超时、回传），
插件模块只做 WorkBuddy 内执行（`$.fs` / `$.clock.every` / `$.model.complete` / `$.session`，A 路才用到
`$.agent.spawn` / `$.prompt.submit`），两边用 `%TEMP%\workbuddy-voice-{task,result,mod}.json` 三个小文件通信。
**当前真宿主下没有新建会话条目**，语音问答走 B 路直接拿回答。

### 文件

| 文件 | 作用 |
|---|---|
| `notify.mjs` | 三事件 hook（v0.1.0 原样）+ 语音会话静默过滤 |
| `voice-sessions.mjs` | 语音会话静默表（读/写/过期/清理）与标题 `语音：…` |
| `voice-bridge.mjs` | 常驻桥：长轮询取任务、退避重连、超时自保、文件信箱执行、回传、单实例锁；`--check` / `--once` / `--stop` |
| `hooks/index.js` | WorkBuddy 插件模块（mods）：巡检信箱；A 路真实 turn（`$.agent.spawn`→`turn.complete`，含语音会话标记（只到任务截止）、`AskUserQuestion` 拦截、审批兜底）；宿主未接时 B 路 `$.model.complete` 问答（系统提示带当前时间与语音要求）；每实例只探测一次宿主是否接了 A 路 |
| `hooks/hooks.json` | 三事件命令 hook（插件包路线）+ `"modules": ["./index.js"]` |
| `install.mjs` | 原参数不变；新增 `--with-voice`（写登录自启隐藏启动器并立即拉起桥进程）、`--uninstall` 顺带停桥删自启 |
| `voice-selftest.mjs` | 离线自检（假中台 + 假宿主，含「真宿主未接 agent/prompt → model.complete 兜底」用例），`node agent/WorkBuddy/voice-selftest.mjs` |

### 安装 / 启用

1. **钩子（已有）**：`node agent\WorkBuddy\install.mjs`（或 `--project`）。
2. **语音桥**：`node agent\WorkBuddy\install.mjs --with-voice` —— 在 Startup 文件夹写
   `WorkBuddyVoiceBridge.vbs`（隐藏启动，零提权，登录自启）并立即拉起 `node voice-bridge.mjs`。
   不想自启可只手动跑 `node agent\WorkBuddy\voice-bridge.mjs`。
3. **插件模块（执行端）**：把本目录作为插件包加载进 WorkBuddy —— 「插件 → 添加插件」指向
   `agent\WorkBuddy`，或已在 `settings.json` 的 `enabledPlugins` 里启用后**新开任务 / 重启 WorkBuddy**。
   加载成功看日志：`[xiaozhi-voice] 插件模块已加载（会话 …，状态目录 …）`。
4. 中台侧 `wb_bridge` 就绪并重启中台（由 Hermes 侧推，`source=workbuddy`）。

### 验证

```powershell
# 1) 离线自检（不碰中台/板子/模型）：16 项全过
node agent\WorkBuddy\voice-selftest.mjs

# 2) 配置与中台端点自检（无任务应 1 秒内返回 HTTP 200 task=null）
node agent\WorkBuddy\voice-bridge.mjs --check

# 3) 开调试日志后真机联调：唤醒 →「问一下 WorkBuddy 现在几点」
$env:WB_NOTIFY_DEBUG=1; node agent\WorkBuddy\voice-bridge.mjs
# 日志：%TEMP%\workbuddy-voice.log（轮询就绪 / 已取到 / 完成 / 已回传）
# 中台日志：呼名 workbuddy → 语音任务已登记 → 已被取走 → 已回传 → wb 回复（ok=…）
```

### 会话在哪看

**当前真宿主（functional hooks）下不产生新会话/子代理条目**：语音问答走 `$.model.complete`，
只做一次模型补全、不落盘成会话。排查看 `%TEMP%\workbuddy-voice.log`、`workbuddy-voice-result.json`
与 `workbuddy-voice-error.json`（首次探测到宿主未接 A 路时会留一条 `后台子代理不可用…` 诊断；
之后同一会话不再重复探测，也不重复写错误）。
若未来 WorkBuddy 把 `agent.spawn`/`prompt.submit` 接到 functional hooks 宿主，A 路自动生效，
语音任务会以「后台子代理任务」出现在当前活跃会话里，标题 `语音：现在几点`（与 v0.2.0 README 描述一致）。

### 限制与风险

- **不支持工具型任务**：B 路 `$.model.complete` 无工具权限，看不到工作区、不能写文件/发消息；
  用户要求这类操作时，模型会按系统提示如实回答「需要在电脑上打开 WorkBuddy 来完成」。
  这是当前真宿主未接 `agent.spawn`/`prompt.submit` 的硬限制，不是插件能绕过的。
- **没有独立会话条目 / 不落盘**：见上；宿主后续开放新建会话或接上 A 路能力后，按 `runTask` 自动切换。
- **静默窗口（仅 A 路）**：A 路真实 turn 执行期间（≤55 秒）宿主会话被标记为语音会话，这期间该会话里
  **用户自己**的 Stop/审批提醒也会被静音；B 路不标记、无此副作用。
- **autoApprove 风险（仅 A 路）**：`WB_VOICE_AUTO_APPROVE=1`（默认关）时 A 路语音子任务以
  `bypassPermissions` 运行——能对着板子麦克风说话的人即可让 WorkBuddy 执行工具操作（与 Hermes
  `--yolo`、DSH 语音作用域放行同类）；B 路无工具，不涉及审批。默认（`0`）时 A 路遇审批立即回
  `ok:false, error:"需要你授权，请到电脑上确认"`，不干等 60 秒。
- **提问不挂起（仅 A 路）**：A 路语音任务里的 `AskUserQuestion` 被 `classic.PreToolUse` 拦下并回 `deny` + 指引。
- **时间边界**：中台等待 60 秒；桥自保 55 秒（扣 `created_ms` 已过去的时间）；一次一条不并发；
  回传 404 只记一行日志不重试（宁可漏不重）。B 路单次补全通常数秒；超时由巡检定时器兜底回报「超时」。
- **多会话引擎**：同一台机器多个 WorkBuddy 会话引擎都加载插件时，靠 `workbuddy-voice-mod.json`
  的 8 秒租约只让一个干活；`runTask` 后台执行不阻塞巡检心跳；桥进程另有单实例锁（`--once` 也取锁）。
- **未实测项**：B 路在真宿主下的实际回答质量/耗时需重载插件后真机验收（离线自检只验证协议与回退逻辑）；
  桌面端对后台子代理是否有系统级通知（A 路，未发现可过滤钩子）。
- **WorkBuddy 没开 / 没有活跃会话**：桥进程仍会取任务，但心跳不可用时立即回 `ok:false`，不让板子干等 60 秒：
  - 心跳 `at=0`（插件按设计在 `session.end` 收尾停巡检——会话结束/被中断，WorkBuddy 可能还开着）→
    `WorkBuddy 没有活跃会话，请先在 WorkBuddy 里说句话`；
  - 无心跳文件/心跳过期（WorkBuddy 被关掉、升级重启后还没打开任何会话、或插件未加载）→
    `WorkBuddy 没开着或未加载语音插件`；
  - 执行途中会话被中断（心跳变 `at=0`）→ `WorkBuddy 会话中途结束或被中断`。
  升级/重启 WorkBuddy 后需先打开或恢复一个会话（插件模块按会话加载、心跳才起）；发一句话即可恢复。
- 不做流式播报、不做多轮上下文续接、不做超过 60 秒的长任务后台汇报（同 Hermes/DSH v0）。
