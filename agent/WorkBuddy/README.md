# agent/WorkBuddy — WorkBuddy 侧接入件

WorkBuddy 的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话）。
Windows 弹窗 / 结果区行为完全不变，推送是纯旁路：**永远 exit 0，不写 stdout，不改变任何决策**。

| 事件 | 板子表现 | 中台表情 | 挂载点（WorkBuddy hook） |
|---|---|---|---|
| 需要你授权 | 「WorkBuddy 需要你授权」 | silly | `Notification`，`notification_type == permission_prompt` |
| 需要你做出选择 | 「WorkBuddy 需要你做出选择」 | shocked | `PreToolUse`，`tool_name == AskUserQuestion` |
| 一轮任务完成 | 「WorkBuddy 任务已完成」 | excited | `Stop` |

推送走中台 `POST /api/notify`（`X-Notify-Key` 鉴权）。中台不在线、密钥缺失、板子离线
都只写调试日志（默认关闭），不影响 WorkBuddy。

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
# 1) 链路自检：板子应出 excited 脸说「WorkBuddy 任务已完成」
node agent\WorkBuddy\notify.mjs --selftest

# 2) 判定自检：不推送，只看这条 payload 会被判成什么
echo '{"hook_event_name":"Stop","stop_hook_active":false}' | node agent\WorkBuddy\notify.mjs --explain
echo '{"hook_event_name":"PreToolUse","tool_name":"AskUserQuestion"}' | node agent\WorkBuddy\notify.mjs --explain
echo '{"hook_event_name":"Notification","notification_type":"permission_prompt"}' | node agent\WorkBuddy\notify.mjs --explain
echo '{"hook_event_name":"SubagentStop"}' | node agent\WorkBuddy\notify.mjs --explain
```

真实触发（装完、新任务里）：

- 让 WorkBuddy 干一件需要授权的事（写系统目录、跑高危命令）→ 板子出 silly 脸说
  「WorkBuddy 需要你授权」。
- 让它问你一个问题（做选择）→ 板子出 shocked 脸说「WorkBuddy 需要你做出选择」。
- 随便聊完一轮 → 板子出 excited 脸说「WorkBuddy 任务已完成」，说完自动回待机。

看日志：`WB_NOTIFY_DEBUG=1` 时每次判定与 HTTP 结果写进 `%TEMP%\workbuddy-notify.log`
（正常是 `推送 done → excited「WorkBuddy 任务已完成」` 后跟 `HTTP 202 {"ok":true,…}`；
中台没起是 `推送失败：connect ECONNREFUSED …`）。

## 配置（环境变量，全都有缺省）

| 变量 | 默认 | 说明 |
|---|---|---|
| `WB_NOTIFY_URL` | `http://127.0.0.1:8003/api/notify` | 中台通知接口 |
| `WB_NOTIFY_KEY` | 空 | 直接给密钥（优先于下面的文件） |
| `WB_NOTIFY_KEY_FILE` | 空 | 含 `auth_key:` 的 yaml；空则用仓库内中台那份 |
| `WB_NOTIFY_DEVICE_ID` | 空 | 多台板子同时在线时必填 |
| `WB_NOTIFY_TIMEOUT_MS` | `1500` | 单次 POST 超时（hook 是同步等的，别调大） |
| `WB_NOTIFY_DEBUG` | 空 | `1` 开启调试日志 |
| `WB_NOTIFY_DEBUG_LOG` | `%TEMP%\workbuddy-notify.log` | 调试日志路径 |
| `WB_NOTIFY_DRY_RUN` | 空 | `1` 时只打印 payload，不发请求 |

## 说明

- **三句已进中台预缓存**：`config/assets/workbuddy_notify_{approval,clarify,done}.wav`
  （EdgeTTS `zh-CN-XiaoxiaoNeural`，24 kHz 单声道，与对话同音色），中台 `notifyHandle.py`
  的 `FIXED_NOTIFY_AUDIO` 已加三条映射，命中后直发音频、零外呼。改映射属服务端改动，
  **中台要重启才生效**；重新克隆后 wav 不在库里，跑 `agent/WorkBuddy/gen-notify-wav.sh`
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
