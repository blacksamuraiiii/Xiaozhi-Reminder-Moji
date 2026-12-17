# WorkBuddy hooks 抄底记录（2026-12-07）

给 `agent/WorkBuddy/` 做接入时把 WorkBuddy 的钩子机制翻了一遍（应用 5.12.3，内核是 CodeBuddy，
CLI bundle：`…\Programs\WorkBuddy\versions\5.12.3\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs`）。
结论是**跟 Claude Code 同源**：事件名、payload 字段、配置形状都一致，只多了几个自家事件。
这份笔记只记实测到的事实，省得下一个人再去反编译。

## 1. 配置在哪

- 用户级：`~/.workbuddy/settings.json` 的 `hooks` 键（我们走的就是这条）。
- 项目级：`<cwd>/.workbuddy/settings.json`（同键，装法 `install.mjs --project`）。
- 插件级：插件根目录的 `hooks/hooks.json`（`hooks` 键或直接顶层），命令里可用
  `${CODEBUDDY_PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_ROOT}` 指回插件目录；也支持插件清单 `plugin.json`
  里的 `hooks` 字段指向文件。
- 读取点：`HookManager.getHooks(event)` 每次现取 `settingsManager.get("hooks")`，并按事件合并
  插件钩子与 SDK 钩子。`disableAllHooks` / `allowManagedHooksOnly` 只来自托管策略，不影响本机。

形状（`hooks[事件名] = 数组`，每项一个 matcher + 一组执行体）：

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "^AskUserQuestion$",
        "hooks": [{ "type": "command", "command": "node C:/…/notify.mjs", "timeout": 5 }] }
    ],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node C:/…/notify.mjs", "timeout": 5 }] }]
  }
}
```

- `matcher` 是**正则字符串**（`new RegExp(matcher).test(matchValue)`，编译失败则退化成全等比较）；
  不给 matcher 就是全匹配。
- 匹配目标（matchValue）随事件不同：`PreToolUse`/`PostToolUse`/`PermissionRequest` 用工具名，
  `Notification` 用 `notification_type`，`UserPromptSubmit`/`SessionStart`/`SessionEnd` 用各自的
  source/reason 等，其余事件为空。
- 执行体 `type`：`command` / `prompt` / `agent` / `http`。`timeout` 单位是**秒**。
  `once: true` 表示成功一次后本会话不再触发。
- 执行体的环境变量是**白名单式准备**的（`prepareEnvironment`），不是整个 process.env；
  实测命令里直接写 `WB_NOTIFY_DEBUG=1 node …` 这种前置赋值**不生效**（也见过不报错就是没传进去），
  需要开关就走配置文件或脚本内部默认。

## 2. 事件表

bundle 里的事件枚举（`hook_event_name` 用这些字符串）：

```
PreToolUse  PostToolUse  PostToolUseFailure  Notification  PermissionRequest  PermissionDenied
UserPromptSubmit  SessionStart  SessionEnd  Stop  StopFailure  FinalStop  SubagentStart  SubagentStop
PreCompact  PostCompact  WorktreeCreate  WorktreeRemove  ConfigChange  InstructionsLoaded
Elicitation  ElicitationResult  TaskCreated  TaskCompleted  TeammateIdle  Setup  FileChanged
CwdChanged  UserPromptExpansion
```

`Notification` 的 `notification_type`：`permission_prompt` / `idle_prompt` / `auth_success` /
`elicitation_dialog`（后两个在本版里只有定义，没有派发点）。

## 3. 三个事件的口径（实测 payload）

喂进 stdin 的是一整块 JSON，实测样例（`PreToolUse`，省略长字段）：

```json
{
  "hook_event_name": "PreToolUse",
  "tool_name": "Bash",
  "tool_input": { "command": "…", "description": "…" },
  "session_id": "205ccf0a-…",
  "transcript_path": "C:\\Users\\…\\.workbuddy\\projects\\…\\<session>.jsonl",
  "cwd": "c:\\Users\\…\\WorkBuddy\\2026-12-07-16-19-02",
  "call_id": "call_00_…",
  "tool_use_id": "call_00_…",
  "agent_type": "cli",
  "permission_mode": "bypassPermissions",
  "client": "WorkBuddy",
  "version": "5.12.3",
  "generation_id": "01a24f96…",
  "model": "deepseek-v4.1-flash"
}
```

| 想要的语义 | 用哪个事件 | 为什么 |
|---|---|---|
| 需要你授权 | `Notification` + `notification_type=permission_prompt` | 派发点在「审批框真的要弹出去」那一刻（界面路径里紧跟着 `Approval dialog shown for tool … waiting for user response`），**只有用户真被打扰才触发** |
| 需要你做出选择 | `PreToolUse` + `tool_name=AskUserQuestion` | 提问工具就是 `AskUserQuestion`；实测问一次只有这一条 hook，没有 Notification，不会重复 |
| 一轮完成 | `Stop` | 一轮正常收尾；子代理走 `SubagentStop`；`stop_hook_active=true` 表示这次停是 Stop 钩子自己续跑触发的，要跳过 |

**为什么不用 `PermissionRequest` 做主触发**：它在 `applyModeFinalization` 里、**自动审批之前**
派发（auto 模式下先问钩子、再由辅助模型裁决），用户全程没被打扰却会触发——放到板子上就是
「WorkBuddy需要你授权」的假警报。我们的做法是：默认只认 `Notification`，
`install.mjs --with-permission-request` 才加挂它做兜底，脚本内部 8 秒窗口去重把两条并成一条。

## 4. 执行环境实测

- 命令**不是**在完整 shell 里跑的：`/bin/bash` 只是默认 `shell` 名，Windows 上实际由 hookExecutor
  spawn；写 `"C:/…/node.exe" "C:/…/script.mjs"` 这种纯带引号绝对路径两边都通，写成
  `VAR=1 cmd` 这种 shell 语法就不一定生效。
- 进程 PATH 里**有** `~/.workbuddy/binaries/node/versions/<ver>`、PortableGit 的 `usr/bin`、
  以及中台/node 生态的一堆目录，所以 hook 命令直接写 `node xxx.mjs` 可用。
- 环境变量里有 `CODEBUDDY_PROJECT_DIR` / `CLAUDE_PROJECT_DIR`（= 当前项目目录）、
  `CODEBUDDY_SESSION_ID`；`SHELL` 为空、`COMSPEC` 存在。**不保证**有 `HOME`。
- 网络：hook 进程能直连本机中台 `127.0.0.1:8003`（实测 202 + 板子出声）。
- stdout：对 `Stop` 这类事件，hook 的 stdout 会被当「续跑理由」注入上下文，所以
  **推送脚本一律不写 stdout**，调试信息只落文件。
- 退出码：`0` 放行；非 0 表示 block（`Stop` 上会被当成「别停」的理由）。我们的脚本永远 `exit 0`。

## 5. 坑

- **热加载不可靠**：装上 hooks 后同一会话里有时能立刻生效（实测第一次装完 20 秒内就触发了），
  有时连续几次改写 `settings.json` 之后就再也不触发——改完最稳的是**新开任务 / 重启 WorkBuddy**。
- 备份：`settings.json` 里还有 sandbox 规则、插件开关等一大堆东西，改之前一定先 `cp`；
  `install.mjs` 每次写盘都会生成 `settings.json.bak-notify-<时间戳>` 并只留最近 3 份。
- 幂等：靠命令字符串里的 `agent/WorkBuddy/notify.mjs` 认领条目，重装会先摘自己的再加回去，
  别人的钩子不动。
- 子代理、取消、报错的一轮：`Stop` 只在正常收尾时来，`SubagentStop` 是子代理自己的收尾，两者别混。

## 6. 自己验一遍的方法

```powershell
# 判定（不推送）
'{"hook_event_name":"Stop","stop_hook_active":false}' | node agent\WorkBuddy\notify.mjs --explain
# 真推一条（板子应该出声）
node agent\WorkBuddy\notify.mjs --selftest
# 调试尾巴
$env:WB_NOTIFY_DEBUG=1; Get-Content "$env:TEMP\workbuddy-notify.log" -Tail 20
```

要看 hook 到底有没有被调用，最省事的办法是挂一个「只把 stdin 追加到文件」的探针脚本，
用绝对路径 node 去跑，然后在中台日志里对时间戳。

## 7. 常驻模块（mods）与语音呼名（2026-12-17 复查，WorkBuddy 5.13.1）

给语音呼名桥接做 §3.0 能力探查时的结论，省得下一个人再翻一遍：

- **插件包支持 mods**：`hooks/hooks.json` 里 `"modules": ["./index.js"]`，模块导出
  `export function register(on)`，用 `on('事件', async ($, event, next) => …)` 注册回调。
  同一份 `hooks.json` 可以**同时**有 `hooks`（命令钩子）和 `modules`（官方内置插件
  `subscription-gate` 就是这么写的），所以插件包路线不用拆成两个插件。
- **mod 跑在隔离 realm**：`CBC_MODS_ISOLATE` 默认开，`import 'node:…'` 在加载期被拦截，
  拿不到 `require/process/global`。能力全走注入的 `$`：
  `$.fs.read/write/exists/stat`、`$.env.get('字面量名')`、`$.clock.now/sleep/every/after`、
  `$.store.get/set`、`$.http.fetch(url, {method, headers, body})`、`$.process.run/spawn(argv)`、
  `$.session.id/model/messages/...`、`$.prompt.submit({text, wait, origin})`、`$.agent.spawn(input)`、
  `$.plugin.name/root`、`console.error`。契约全在
  `resources/app.asar.unpacked/cli/builtin/mods/host-api.json`（149 个事件 + 类型声明）。
- **没有「新建会话」API**：host-api 里没有 `session.create`，`$.prompt.submit` 只能提交到
  当前会话，`$.agent.spawn` 在当前会话里起后台子代理（`{agentId}`，答案走 `turn.complete`
  事件的 `answer`，`description` 即任务标题，`permissionMode: 'bypassPermissions'` 只作用于该子代理）。
  语音任务因此以「子代理任务」落在当前活跃会话，做不到侧边栏独立会话条目。
- **`$.agent.spawn` 输入**：`AgentSpawnInput` 必填 `tool_use_id/prompt/description/subagentType/
  provider{plugin,tier}/parentModel/background/fork`；内置子代理类型有
  `general-purpose/explore/plan/statusline-setup`。
- **CLI `codebuddy -p` 不能当执行器**：桌面端登录态不落盘为 CLI 可读凭据，直接跑报
  `Authentication required. Please use /login`（设 `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_AUTH_FILE_PATH`
  也不行），且 headless 会话不写 `workbuddy.db` 的 `sessions` 表、不进桌面会话列表。
- **桌面端引擎形态**：Electron 主进程 fork `WorkBuddy-app.exe --… daemon-app-server-entry.js --stdio`
  （常驻），会话运行时在 daemon 里（`ConversationPool`），mod 随会话引擎加载/卸载；
  `~/.workbuddy/wbipc/endpoint.json` 是主进程↔CLI 的带 ticket 的命名管道（hello+nonce+HMAC 握手），
  不是给插件用的，别去碰。
- **语音链路落地**：桥进程（`voice-bridge.mjs`，node 常驻、只做 HTTP 客户端、不开端口）长轮询中台，
  任务经 `%TEMP%\workbuddy-voice-{task,result,mod}.json` 信箱交给 mod 执行；语音会话 id 写
  `%TEMP%\workbuddy-voice-sessions.json`（5 分钟），`notify.mjs` 命中即静默。
  离线自检 `node agent/WorkBuddy/voice-selftest.mjs`（假中台 + 假宿主，14 项）。
