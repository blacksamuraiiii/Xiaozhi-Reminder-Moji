# WorkBuddy 语音呼名桥接任务计划书

> 背景：「唤醒 → 说『问一下 hermes 现在几点』/『问一下 DSH 现在几点』→ 中台呼名转本机 agent → 回答播回板子」两条链路都已真机验收（2026-12-17，见 `notes/任务计划-DSH语音呼名-20261217.md`）。现在给 WorkBuddy 补齐**语音呼名转 WorkBuddy**。
>
> 交付对象：WorkBuddy。读完本文直接改 `agent/WorkBuddy/` 插件即可；不需要改 WorkBuddy 宿主核心、不需要改中台代码。中台侧的语音任务中转端点已上线（server `c5af6c1c`，通用 source），呼名分派 `wb_bridge`（source=workbuddy）由 Hermes 侧按 §2 契约补，联调前会加好；DSH 侧已验证过同一套契约。

## Goal

板子唤醒后说「问一下 WorkBuddy 现在几点」→ 中台把话作为任务挂起 → WorkBuddy 插件取走任务并在 WorkBuddy 内跑完一轮、取回最终回答 → POST 回中台 → 中台用现有 notify_hub 把回答播报到板子（**只播一次**，不能再冒出「WorkBuddy任务已完成」抢播）。

## 范围（做与不做）

做：
- WorkBuddy 插件新增语音任务客户端：长轮询中台 `GET /api/voice-task/next?source=workbuddy` 取任务 → 在 WorkBuddy 内新建一条独立会话/任务执行 → 取本轮最终回答 → `POST /api/voice-task/reply` 回传。
- 语音触发的会话/任务对现有三事件（审批/选择/完成）推送静默。
- 语音任务的审批与提问不挂起（§3.4）。
- 语音会话要**落盘且在 WorkBuddy 界面可查**（§3.2、§4.3，DSH 踩过的坑）。
- 插件 README / 安装器 / hooks.json / plugin.json 版本（0.1.0 → 0.2.0）同步更新。

不做：
- 不开监听端口（沿用约定：WorkBuddy 插件只做 HTTP 客户端；中台长轮询够用）。
- 不改中台代码（`/api/voice-task/*` 已就绪；呼名 `wb_bridge` 由 Hermes 侧实现，契约见 §2）。
- 不做流式播报、不做多轮上下文续接、不做超过 60 秒的长任务后台汇报（同 Hermes/DSH 停在 v0）。
- 不改日常手动会话的审批策略、通知/弹窗行为和原有三事件推送；不改三句固定话术文本。
- 不把长轮询塞进 hook 命令（hook 是同步短进程，timeout 5 秒，见 §4.4）。

## 1. 现状基线（WorkBuddy 插件 v0.1.0）

- 文件：`agent/WorkBuddy/notify.mjs`（hook 命令）、`install.mjs`（settings.json 安装器）、`hooks/hooks.json`（插件包形式）、`.workbuddy-plugin/plugin.json`、`README.md`。
- 已实现的三个 hook 挂载点（改造必须保留并回归）：
  - `Notification`，`notification_type == permission_prompt` → 推 silly「WorkBuddy需要你授权」
  - `PreToolUse`，`tool_name == AskUserQuestion` → 推 shocked「WorkBuddy需要你做出选择」
  - `Stop`（`stop_hook_active !== true`）→ 推 excited「WorkBuddy任务已完成」
- 推送走 `POST /api/notify`（`X-Notify-Key`），密钥解析 `WB_NOTIFY_KEY` → `WB_NOTIFY_KEY_FILE` → 仓库内中台 `data/.config.yaml`；fire-and-forget、同一 kind 8 秒去重（`%TEMP%\workbuddy-notify-state.json`）；hook 永远 `exit 0`、不写 stdout；调试日志 `WB_NOTIFY_DEBUG=1` 写 `%TEMP%\workbuddy-notify.log`。
- 安装：`node agent\WorkBuddy\install.mjs [--project|--dry-run|--uninstall|--with-permission-request]`，幂等、写前备份、只动 hooks 字段。
- 同时是 WorkBuddy 插件包（`.workbuddy-plugin/plugin.json` + `hooks/hooks.json`，`${CODEBUDDY_PLUGIN_ROOT}` 指回本目录）。

## 2. 中台契约（已实现：server `c5af6c1c`；WorkBuddy 按此对接）

服务全部在 `http://127.0.0.1:8003`，鉴权头与现有 `/api/notify` 相同：`X-Notify-Key: <server.auth_key>`（`resolveKey()` 可复用）。`source` 固定用 `workbuddy`。

上线自检（无任务时应 1 秒内返回；401=key 不对，404=中台还是旧代码）：
```bash
curl -sS -H "X-Notify-Key: <server.auth_key>" \
  "http://127.0.0.1:8003/api/voice-task/next?source=workbuddy&wait=1"
# 预期: {"ok": true, "task": null}
```

### 2.1 取任务（长轮询）
`GET /api/voice-task/next?source=workbuddy&wait=20`
- `wait`：秒，1–25，缺省 20；小于 1 按 1 秒、大于 25 按 25 秒处理。
- 无任务（超时）：200 `{"ok": true, "task": null}`。
- 有任务：200 `{"ok": true, "task": {"id": "<32位hex>", "text": "现在几点\n\n（回复会被语音播报：请用中文口语简短回答，不超过 80 字，不要用 Markdown、列表或代码块。）", "created_ms": 1797480000000}}`。
- `task.text` 已是「用户内容 + 语音提示」，插件**原样作为用户消息提交**，不要自己再加提示、不要去呼名。
- 同一 source 同一时刻最多一条在途：取走后到回传前，再次取任务**立即**返回 `{"ok": true, "task": null}`（不挂起）。
- 失败统一 `{"ok": false, "error": "..."}`：400 参数错 / 401 key 错 / 503 中台未配 `server.auth_key`。
- 中台未起/连接拒绝：退避重试（§3.6）。

### 2.2 回传回答
`POST /api/voice-task/reply`，JSON：
```json
{"id": "<task.id>", "text": "现在是中午十二点五十四分。", "ok": true}
```
- 成功：200 `{"ok": true}`。
- 字段校验：`id` 非空字符串；`ok` 缺省 `true`（布尔）；`text` 去首尾空白后成功时不能为空、≤4000 字；`error` 可选字符串（中台截断到 300 字）。
- `ok:false`（可带 `error`）：中台按失败播报兜底提示（「WorkBuddy 没回话，稍后再试一次」）。
- 未知/过期 id：404 `{"ok": false, "error": "任务不存在或已过期"}`；插件只记一行日志、不重试。
- 中台等待上限默认 60 秒（Hermes 侧 `wb_bridge.timeout_seconds`），到点播「没来得及回」。`text` 由中台负责去 Markdown、压一行、截断（≤300 字），插件回最终回答原文即可。

## 3. WorkBuddy 插件改造要求

### 3.0 先探宿主能力（必做第一步）
WorkBuddy 的插件运行形态可能不止一种；先确认你宿主真实可用的能力，写进 README 并开工：
- 现有 `hooks/hooks.json` 的 command hook 是**短命进程**（每次事件起一次 node，timeout 5s）——不能在里面做 20 秒长轮询。
- 你是否有**常驻宿主能力**可用：随机插件模块（`hooks.json` 的 `{"modules":["./index.js"]}`、`register(on)` 事件回调）、Mods / resident 插件，或宿主允许调用的会话/任务 API。
- 需要四件事齐全：① 后台长轮询（常驻进程或宿主调度；不新开端口）；② 在 WorkBuddy 内**新建独立会话/任务**提交一条用户消息；③ 拿到该会话的最终助手文本与会话标识；④ 能把该会话标记为语音会话供 hook 静默。
- 若宿主确实没有常驻插件能力（四件事凑不齐），不要硬凑：在 README 写明限制，并给用户一个替代方案（例如改由中台用 WorkBuddy 自带 `codebuddy`/`cbc` CLI 一次性调用，另立计划），由用户拍板。

### 3.1 任务轮询客户端（常驻侧）
- 启动后若 `enabled` 且语音子开关（建议 `voice.enabled`，缺省 `true`）开：空闲 → 长轮询 `GET /api/voice-task/next?source=workbuddy&wait=20` → `task=null` 继续 → 有任务进入 §3.2 执行 → §2.2 回传 → 回到空闲。
- 处理中**不要**再次取任务（同一 source 一次一条）。
- 可禁用：`enabled:false` 或 `voice.enabled:false` 时不发任何请求，不影响现有三事件。
- 用 Node 内置 `http`；不引入新依赖；不阻塞宿主事件循环。

### 3.2 在 WorkBuddy 内执行一条语音任务（且落盘可查）
- 新建一条**独立**会话/任务（不占用用户当前会话、输入框与焦点），把 `task.text` 原样作为用户消息提交，等这一轮结束，从助手最终回复取纯文本（只取最终答复，不要工具日志/思考）。
- **会话必须可见、可追溯**（DSH 的教训）：标题写成 `语音：<用户内容首段>`；在 WorkBuddy 的会话/任务列表里应能看到这一条（说明在哪个界面、哪类列表可见，写进 README），不要只跑内存线程不落盘或只留一条不可见记录。一次任务一条会话，完成后保留历史，不把它当下一句上下文。
- 超时自保：从取到任务起约 55 秒（扣掉 `created_ms` 已过去的时间）仍未结束，中止本轮并回 `ok:false, error:"超时"`；中台 60 秒自己也会兜底。
- 如果宿主 API 无法建独立会话、只能借用当前会话：先在 README 写明打断风险并回报用户，不要默默这么做。

### 3.3 语音会话静默（防重复「WorkBuddy任务已完成」）
- 现有 `Stop` hook 会在一轮结束时推 excited「WorkBuddy任务已完成」；语音任务的这一轮**不能推、也不能弹通知**，否则板子会先播这句再播答案（Hermes/DSH 都踩过）。
- WorkBuddy 的 hook 是每次事件起一个短命 node 进程，内存标记不可用：把语音会话标识（hook payload 里的 `session_id` 或宿主实际等价字段）**持久化到一个临时状态文件**（例如 `%TEMP%\workbuddy-voice-sessions.json`，记 `{id: expiresAt}`，有效期 5 分钟，任务结束清理；并发安全写临时文件后 rename）。
- `notify.mjs` 在 classify 之后、push 之前先查：该 hook 的会话 id 属于语音会话 → 直接跳过推送/弹窗（hook 仍 `exit 0`、不写 stdout、不改变决策）。
- 覆盖事件：`Stop`（完成）、`Notification`（permission_prompt 授权）、`PreToolUse`（AskUserQuestion 选择）。日常手动会话与子代理过滤、8 秒去重逻辑**完全不变**。
- 语音会话的审批/提问也按 §3.4 在语音侧接管/静默，不弹任何界面。

### 3.4 审批与提问不能挂起
- **审批**：优先按宿主权限能力给这条语音会话设「跳过审批/自动批准」（WorkBuddy/CodeBuddy 权限模式里有 `bypassPermissions` 一类）；**只作用于语音会话**，日常手动会话权限策略不变。做不到按会话设置时：收到该会话的审批请求立即结束任务，回 `ok:false, error:"需要你授权，请到电脑上确认"`，不能等 60 秒超时。
- **提问（AskUserQuestion）**：语音任务不能等界面作答。给语音会话配自动答复/指引（让模型按最稳妥、可逆方案继续，或在最终回答里把要用户决定的事写出来由板子念出）；若只能由 hook 拦截，则 hook 层返回改写的答复并在最终答案里带上问题；不要挂起。
- 配置项 `voice.autoApprove`（缺省 `true`，可关）+ README 风险提示：能对着板子麦克风说话的人即可让 WorkBuddy 在该语音会话里执行工具操作（与 Hermes `--yolo`、DSH 语音作用域放行同类）。

### 3.5 结果文本
- 取本轮助手最终文本（text 块；空则回 `ok:false` + error）。不做 Markdown 清洗/截断（中台做）；不要把长工具输出当回答。

### 3.6 健壮性与日志
- 中台不可达/超时/断线：退避重连（2s → 4s → 5s 上限；成功一次即重置）；同一原因只打一次日志，不刷屏，不抛异常，不影响 WorkBuddy。
- 已取到但回传失败的任务不重试（中台超时兜底，宁可漏不重）。
- 日志统一前缀 `[xiaozhi-voice]`（可沿用 `WB_NOTIFY_DEBUG=1` 写 `%TEMP%\workbuddy-voice.log` 的约定）；不打印 `X-Notify-Key`、不打印完整敏感路径；只打 task.id/长度/耗时/错误摘要。
- 任何插件异常 `try/catch` 吞掉记日志；不改变 WorkBuddy 退出码；hook 命令保持不写 stdout、永远 exit 0。
- 配置项（env 或宿主配置，全部有缺省）：
  - 复用 `WB_NOTIFY_URL` 的 origin 拼 `/api/voice-task/*`（或新增 `WB_NOTIFY_VOICE_BASE_URL` 缺省 `http://127.0.0.1:8003`）
  - `WB_VOICE_ENABLED`（默认 `1`）、`WB_VOICE_WAIT_SECONDS`（默认 20，1–25）、`WB_VOICE_AUTO_APPROVE`（默认 `1`）
  - 密钥与 url 沿用现有 `resolveKey()` / `WB_NOTIFY_KEY` / `WB_NOTIFY_KEY_FILE`。

### 3.7 安装与打包
- 若新增 hook 事件或宿主模块注册：`install.mjs` 的 `buildHooks()` / `stripOwn` / `mergeOwn` 幂等逻辑同步支持（保留 `--project`、`--dry-run`、`--uninstall`、`--with-permission-request` 与备份）；`hooks/hooks.json`（插件包路线）同步更新；`${CODEBUDDY_PLUGIN_ROOT}` 相对路径不要写死。
- `.workbuddy-plugin/plugin.json` 升到 `0.2.0`、描述更新；`README.md` 增加「语音呼名转 WorkBuddy」章节（链路、配置表、安装/重启、验证、限制、会话在哪看）。

## 4. 经验与踩过的坑（照抄别重犯）

1. **呼名与内容裁剪不在插件做**：中台 `wb_bridge` 负责句首呼名（招呼语/引语 + `workbuddy`/`work buddy`/`wb`/音译别名）、剥掉呼名、拼语音提示；插件收到 `task.text` 是待执行内容。识别成别的写法反馈给用户补中台别名/纠错表。
2. **「任务已完成」抢播**：Hermes（hook 在 gateway 进程，环境变量传不过去）与 DSH（turn/end 推送）都踩过；WorkBuddy 的 `Stop` hook 同样会在语音任务结束那一轮触发——§3.3 必须做，而且因为 hook 每次是新进程，标记要落盘到临时状态文件（带上时间戳/清理）。
3. **会话可见性**：DSH 的会话已落盘但不在「任务区」（那是 Agent Teams 共享任务板，不是普通会话列表），用户找不到。WorkBuddy 的语音会话要作为正常会话/任务出现在它的列表里（标题 `语音：…`），README 要明确写出「去哪能看到这条语音会话」。
4. **长轮询不能放 hook 命令里**：WorkBuddy hook 是同步等待、timeout 5 秒；必须放常驻模块/宿主能力（§3.0），hook 只做静默过滤这类秒级判定。
5. **超时边界**：中台等待 60 秒 < 板子空闲断链 120 秒；插件自保 55 秒；一次一条不并发。
6. **别动固定话术**：三句文本与中台 `FIXED_NOTIFY_AUDIO` 预缓存 wav 逐字对应；改字命中不了缓存还换音色。事件/表情语义不变。
7. **别用环境变量给 hook 传会话标记**（Hermes 教训）；用落盘文件 + session id 或在宿主会话创建时自带的可查标记。

## 5. 改动文件清单（WorkBuddy 侧）

| 文件 | 改动 |
|---|---|
| `agent/WorkBuddy/notify.mjs` | 语音会话静默过滤（三事件判定前查语音会话表；仍 exit 0/不写 stdout）；保留三事件与 8s 去重 |
| 新增宿主侧模块（如 `agent/WorkBuddy/voice-client.mjs` / `hooks/index.js` 等，按选型） | 长轮询取任务、建独立会话执行、取最终回答、回传、会话标记、autoApprove/提问处理、退避 |
| `agent/WorkBuddy/install.mjs` | 新钩子/模块注册（如需要）幂等安装与卸载、备份；保留原参数 |
| `agent/WorkBuddy/hooks/hooks.json` | 同步新增条目（若使用插件包路线） |
| `agent/WorkBuddy/.workbuddy-plugin/plugin.json` | version 0.2.0、描述更新 |
| `agent/WorkBuddy/README.md` | 新增语音呼名章节：链路、中台契约、配置表、安装/重载、验证步骤、限制、会话查看位置 |

## 6. 验收（可执行清单）

静态：
- [ ] `node --check agent/WorkBuddy/notify.mjs`（及新模块）通过；plugin.json/hooks.json 合法 JSON。
- [ ] grep 确认无密钥、无内网 IP/MAC 进仓库。
- [ ] 原有 `--explain` 判定三事件仍正确、`--selftest` 仍只推一条「WorkBuddy任务已完成」。

联调（中台 `wb_bridge` 就绪 + WorkBuddy 重载插件）：
- [ ] 插件日志出现 `[xiaozhi-voice]` 轮询就绪（或所选宿主路径就绪）。
- [ ] 唤醒「你好小智」→ 说「问一下 WorkBuddy 现在几点」→ 板子**只播一次**答案；无「WorkBuddy任务已完成」；无并列提示音。
- [ ] 中台日志：`呼名 workbuddy（device=…）`、`语音任务已登记 source=workbuddy`、`语音任务已被取走 source=workbuddy`、`语音任务已回传 source=workbuddy`、`wb 回复（ok=…）`。
- [ ] WorkBuddy 会话/任务列表里能看到一条标题 `语音：现在几点` 的会话（README 写清的界面里），点开内容完整。
- [ ] 带工具任务（如「WorkBuddy 帮我记一下明天开会」）能完成；涉审批时 autoApprove=true 自动完成，设 false 时立即回「需要你授权」不干等 60 秒。
- [ ] 日常手动会话回归：普通一轮 → 「WorkBuddy任务已完成」；审批 → 「WorkBuddy需要你授权」；提问 → 「WorkBuddy需要你做出选择」；8 秒去重照旧；子代理不推。
- [ ] 中台停掉 8003 再起：退避重连、不刷屏、不抛异常；恢复后自动继续。
- [ ] 超时：中台临时设 `wb_bridge.timeout_seconds: 5`，任务慢于 5 秒 → 板子播超时兜底；插件回传 404 只记一行日志、无崩溃不重复。
- [ ] 单条在途：处理中不重复取任务。

## 7. 风险与开放问题（WorkBuddy 先调研再动手）

- 宿主是否具备常驻插件模块 / 任务 API 四件套（轮询、建会话、取最终文本与会话 id、会话标记）；若不具备，按 §3.0 回报并给替代方案，不要假做。
- 语音会话如何在 WorkBuddy 的会话/任务体系统一落盘并显示；不同版本 UI 的入口位置写进 README。
- 按会话免审批与提问自动答复在 WorkBuddy/CodeBuddy 权限模型里能否只作用于单会话；不能则按 §3.4 降级。
- WorkBuddy 客户端自身是否对后台新会话有系统通知（若有，未发现可过滤钩子，README 标未实测）。
- 中台侧 `wb_bridge`（呼名 `workbuddy`/`work buddy`/`wb`/音译别名，source=workbuddy）由 Hermes 侧实现并推远端；联调前确认中台已重启加载。

---

（撰写：Hermes Agent，2026-12-17；参照 Hermes 语音呼名 v0 与 DSH 语音呼名 v0 的落地经验；契约端点同 DSH：`/api/voice-task/next`、`/api/voice-task/reply`，source 改 `workbuddy`）

## 8. 联调阻塞记录：插件模块无法发起 WorkBuddy 一轮（2026-12-17 实测）

现象（2026-12-17 16:16 / 16:25 两次真机）：
- 中台日志：`呼名 wb` → `语音任务已登记 source=workbuddy` → `语音任务已被取走 source=workbuddy` → 同一秒 `语音任务已回传 ok=False` → `wb 任务失败: WorkBuddy 无法执行语音任务`。
- 板子播「WorkBuddy 没回话，稍后再试一次」。
- 诊断文件 `%TEMP%\workbuddy-voice-error.json`（插件 `noteError` 写入）：
  `prompt.submit 调用失败：workbuddy-xiaozhi-notify: $.prompt.submit is unavailable: the host did not wire this capability`
  前置的 `$.agent.spawn` 同样未返回 agentId（同一原因：capability 未接）。

定位：
- 能用的：`$.fs.read/write`、`$.env.get`、`$.clock.every`、`$.session.id`（心跳、任务信箱、语音会话静默表都正常）；桥 `voice-bridge.mjs` 长轮询正常，能取任务/回传。
- 不能用的：`$.agent.spawn`、`$.prompt.submit`。查看 WorkBuddy 5.13.1 桌面端实际运行的 `resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs`：CLI host 给 mods 挂的 host bindings 没有接 agent / prompt 这两个服务（`host-api.json` 文档里有，但这个进程没 wiring），所以运行期返回上面那句 deny。
- 因此自带的 `voice-selftest.mjs`（假宿主把 `agent.spawn`/`prompt.submit` 都接上了）通过，不能代表真宿主可用。

需要 WorkBuddy 侧解决（保持中台契约、三事件、静默与 60s 限制不变）：
找一条**在当前 WorkBuddy 5.13.1 真宿主里确实能发起一轮并拿到最终回答**的入口，满足：能提交 `task.text`、拿到最终文本与会话 id、语音会话不触发 Stop/审批/选择推送、≤60s、不开监听端口、不改日常会话行为。候选方向（先查证再改，别再以假宿主自检当验收）：
1. 其它已 wiring 的宿主能力能否发起一轮（例如 `$.session.append` / `$.session.send` / `$.prompt.*` 中真有接的部分 / command / tool.call / ui / mcp 等）；
2. Mods（Web UI Creator 侧）宿主 bindings 是否完整（agent.spawn/prompt.submit 可能只在那边 wired）；把执行端迁到那边；
3. WorkBuddy 自带 CLI：`resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs` 支持 `-p/--print --output-format text -y` 等（等同 Claude Code 无头），但直接运行提示 `Authentication required. Please use /login command to sign in`——查能否用桌面端登录态/环境变量/内部 API 调通；
4. 桌面端本地 HTTP/REST/ACP 入口提交任务。

诊断与状态文件：`%TEMP%\workbuddy-voice-mod.json`（心跳）、`workbuddy-voice-error.json`（插件错误）、`workbuddy-voice.log`（桥日志，需 `WB_NOTIFY_DEBUG=1`）、`workbuddy-voice-task.json` / `workbuddy-voice-result.json`（信箱）。
