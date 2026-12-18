# agent/DSH — DSH（DeepSeek Harness）侧接入件

DSH 桌面端的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话）；从 v0.2.0 起
还承接中台的**语音呼名转 DSH**：对板子说「问一下 DSH 现在几点」，插件在 DSH 里新建会话执行，
把最终回答回传中台，由中台播报到板子。插件只做 HTTP 客户端，**不监听任何端口**。

| 事件 | 板子表现 | 中台表情 | 挂载点 |
|---|---|---|---|
| 需要授权（沙箱提权、危险操作） | 「DSH需要你授权」 | silly | `approval/request` waterfall |
| 需要你做选择（含计划评审） | 「DSH需要你做出选择」 | shocked | `user-questions/request` waterfall |
| 一轮任务完成 | 「DSH任务已完成」 | excited | `turn/end`（`completed`） |

子代理（subagent）会话不播报；取消、报错、超上限的一轮也不播报。三条话术走中台
`POST /api/notify`（`X-Notify-Key` 鉴权），中台不在线只写一行日志，不影响 DSH。

## 为什么是这三个挂载点

- **审批**：`@deepseek-ai/dsh-user-approval` 在真正要人拍板时才 dispatch `approval/request`
  （`policy: never` 在 dispatch 之前就拒绝，所以不会误报）。监听器用 `prepend` 排在链最外层，
  记一笔就 `next()`，决策仍然归界面。
- **提问**：`@deepseek-ai/dsh-user-questions` 的 `ask()` 统一 dispatch `user-questions/request`。
  比看 `tool/call` 里找 `ask_user_question` 更全：计划模式退出时的评审问题直接调
  `ctx.userQuestions`、不经过工具，只有这条链能看见。
- **完成**：`turn/end` 的 `reason.kind === 'completed'` 才是正常收尾的一轮。

## 安装

1. 包已在本目录（`agent/DSH/`），bundle 清单与补丁就位（`package.json` + `cordis.patch.yml`）。
2. DSH 里装本地目录：**插件** → **添加插件** → 选本目录（`…\202612Xiaozhi-Reminder-Moji\agent\DSH`）。
   或用 `plugin_manager` 的 `install_bundle`，target 指向该目录。安装完成后
   profile 里是 `link:` 指向本目录，改代码后在插件行重新启用（或重启 DSH）生效。
3. 前提：中台在线（项目根 `tools\start.bat` 双击即起，约 30 秒起完），且是带
   `/api/voice-task/next`、`/api/voice-task/reply` 的版本（server commit `c5af6c1c` 起，
   **中台改过代码要重启才生效**）。密钥自动从中台
   `xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml` 的 `server.auth_key` 读取
   ——**密钥不进仓库，也不用手工填**。

## 配置项（在插件行的 config 里覆盖，缺省值见 `index.js`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉即不注册任何监听器、不发任何请求 |
| `url` | `http://127.0.0.1:8003/api/notify` | 中台通知接口；语音任务客户端取它的 origin 拼 `/api/voice-task/next`、`/api/voice-task/reply` |
| `key` | 空 | 直接给密钥（优先于 `keyFile`）；三事件与语音任务共用 |
| `keyFile` | 空 | 给一份含 `auth_key:` 的 yaml；空则用仓库内中台那份 |
| `deviceId` | 空 | 多台板子同时在线时必填 |
| `kind` | `speak` | `speak` 出声 / `silent` 只出脸 + 字幕 |
| `timeoutMs` | `2000` | 单次 POST `/api/notify` 超时 |
| `includeSubagents` | `false` | 子代理会话是否也推 |
| `events` | 全 `true` | `{approval, question, done}` 分别开关 |
| `texts` | 三句固定话术 | `{approval, question, done}` 改写话术 |
| `emotions` | `silly/shocked/excited` | `{approval, question, done}` 改表情 |
| `voice.enabled` | `true` | 语音呼名子开关；`false` 时不发任何语音任务请求，三事件照旧 |
| `voice.waitSeconds` | `20` | 长轮询等待秒数，1–25（越界取整夹到范围内） |
| `voice.autoApprove` | `false` | 语音会话的授权请求自动放行（只作用于该语音会话，见下节风险）；默认关，需显式设 `true` |
| `voice.cwd` | 空 | 语音会话工作目录；空 = 跟随正在运行/最近的普通会话 cwd，都没有则用进程 cwd |

密钥解析顺序：`config.key` → `config.keyFile` → 中台自家 `data/.config.yaml`（按包位置推出
`<repo>/agent/DSH/../../xiaozhi-esp32-moji-server/…`）。三者都找不到时只警告一次，之后静默。

## 语音呼名转 DSH（v0.2.0）

### 链路

```
板子「问一下 DSH 现在几点」→ 中台呼名识别、剥呼名、拼语音提示 → 任务登记 source=dsh
  → 插件空闲时长轮询 GET /api/voice-task/next?source=dsh&wait=20 取走 task
  → 插件在 DSH 内新建独立语音会话，原样把 task.text 作为一条用户消息提交
  → 等这一轮 turn/end，取助手最终文本（只认 text 块，去掉思考与工具日志）
  → POST /api/voice-task/reply {id, ok:true, text} → 中台去 Markdown/压一行/截断后用 notify_hub 播报
```

插件不再调 `/api/notify` 播答案，也不做呼名匹配、内容裁剪、Markdown 清理或截断（`text` 超过
4000 字只为过中台校验截到 4000；空文本回 `ok:false`）。

### 中台契约（server `c5af6c1c` 起）

- 全部在 `url` 的同一 origin，请求头 `X-Notify-Key: <server.auth_key>`，与 `/api/notify` 相同。
- `GET /api/voice-task/next?source=dsh&wait=<1–25>`（缺省 20）：
  - 无任务/超时：`200 {"ok": true, "task": null}`
  - 有任务：`200 {"ok": true, "task": {"id": "<32位hex>", "text": "...", "created_ms": ...}}`；
    `task.text` 已是「用户内容 + 语音提示」，插件原样提交，不再加提示、不呼名。
  - 同一 source 同时最多一个在途：取走后到回传前，再次取会立即得到 `task: null`；插件处理中也不会再发起取任务。
  - 错误统一 `{"ok": false, "error": "..."}`：400 参数错 / 401 key 不对 / 503 中台未配 `server.auth_key`。
- `POST /api/voice-task/reply`（`application/json`）：
  - 成功回答：`{"id": "<task.id>", "ok": true, "text": "<最终回答>"}`；`text` 是去掉首尾空白的原文，
    成功时不能为空且 ≤4000 字。
  - 失败：`{"id": "<task.id>", "ok": false, "error": "<原因>"}`（中台截断到 300 字，按失败播报兜底提示）。
  - `200 {"ok": true}` 成功；`404` 表示任务不存在或已过期（多半中台已经超时放过）→ 插件只记一行日志，不重试。
- 中台等待上限默认 60 秒（`data/.config.yaml` 的 `dsh_bridge.timeout_seconds`）。

### 会话、静默与清理

- **每次任务新建一条独立会话**（`session-<uuid>`），不占用用户当前会话、输入框或焦点；标题写成
  `语音：<用户内容首段>` 方便翻历史辨认来源。`cwd` 见 `voice.cwd`。
- 用宿主 API 创建：`ctx.agents.create({ sessionId, meta:{cwd}, setup })`，`setup` 里挂载当前默认
  `ctx.agentPresets`（与 Web 新会话同样的工具/提示词/技能）、再挂语音专属的审批/提问答复者；
  模型路由取 `ctx.agentDefaultModel.currentSelection()`；然后 `agent.followup(一条 user 消息)`。
- **一条任务只用一轮，不续接上下文**：语音会话不复用用户日常会话，任务完成即 `dispose()` 卸载 agent，
  不把它留成下一句的上下文。
- **静默**：取到任务后把会话 id 记进插件内存 `Set`（不靠环境变量）。现有三个监听器（`approval/request`、
  `user-questions/request`、`session/event` 的 `turn/end` 推送）最前面判断：属于语音会话就不推 `/api/notify`、
  不弹审批/提问卡片；审批/提问监听器仍 `return next()`，不吞决策链。语音会话的 `turn/end` 只交给任务收集器，
  所以板子**只会收到中台播报的答案一声**，不会先播「DSH任务已完成」。回传后从 Set 移除。
- 语音任务运行期间不轮询：循环 `await` 整个任务（创建→提交→等本轮结束→回传）后才发起下一次取任务。
- 日常手动会话的审批策略、弹窗行为和原有三事件推送**完全不变**。

### 审批与提问怎么保证不挂起（按宿主实际 API 实现）

宿主的审批策略只有 `ask`（交给答复者链）与 `never`（派发前直接拒绝），**没有**全局或按会话的
「自动批准」开关；答复者本身就是 `approval/request` waterfall 监听器，可以挂在单条 agent 的作用域上。
因此：

- **审批（`voice.autoApprove: true`，默认关、需显式开启）**：在语音 agent 的 `setup` 里用 `agentCtx.on('approval/request', …)`
  挂一个只作用于这条 agent 的答复者，收到请求即 `return 'allowed-once'`（宿主唯一的一次性放行动作）；
  同时用 `ctx.approval.setPolicy(agent, 'ask')` 把这条语音会话的审批策略置为 `ask`，否则默认预设为
  `never` 时请求在派发前就被宿主拒绝、轮不到答复者。只动这一条语音会话，日常会话策略不变。
  **风险提示**：能对着板子麦克风说话的人，就能让 DSH 在这条语音会话里自动放行本需授权的工具操作
  （与 Hermes 单次 `--yolo` 同类）。`voice.autoApprove` 现默认 `false`（拒批并立即回话），
  需要免审批连续任务时再显式设 `true`（muse 评审建议：默认关，知情开启）。
- **审批（`voice.autoApprove: false`，默认）**：同一个作用域答复者改为立即 `return 'rejected'`，并立刻把任务
  定为失败回传 `ok:false, error:"需要你授权，请到电脑上确认"`，不让任务停在界面等审批或干等 60 秒超时。
- **提问（`user-questions/request`）**：同样在语音 agent 作用域挂答复者，收到即代为回答、不弹界面：
  - `intent.kind === 'approval'` 或 `plan-review`：固定选拒绝/不批准的那个选项（绝不替用户批准敏感操作或计划）；
  - 普通 `ask_user_question`：回 `{id, selected: [], custom: "<语音场景指引>"}`，指引模型按最稳妥、可逆的方案
    自行判断继续、不要做不可逆操作，并把仍需用户决定的事项写进最终回答里由板子念出来。
- 自保超时：从取到任务起约 55 秒（扣掉 `created_ms` 已过去的时间，至少留 1 秒）仍未 `turn/end`，
  插件 `cancel` 本轮并回传 `ok:false, error:"超时"`；中台 60 秒自己也会兜底。

### 健壮性与日志

- 语音日志统一前缀 `[xiaozhi-voice]`，三事件推送日志仍是 `[xiaozhi-notify]`；不打印 `X-Notify-Key`，
  不打印完整敏感路径；只打 `task.id`、长度、耗时、错误摘要。
- 中台不可达/超时/断线：每次失败只记一行（同一原因只记一次），按 2s → 4s → 5s 上限退避；成功一次即重置。
  已取到但回传失败的任务不重试（宁可漏一次，由中台超时兜底），然后继续空闲轮询。
- 所有异常在插件内 `try/catch` 吞掉并记日志；不改变 DSH 退出码、不写 stdout。插件卸载/重载时清理函数
  停止轮询、销毁在途请求、唤醒退避等待、结束在途语音任务并 `dispose()` 语音会话。
- 未启用（`enabled:false`）不注册任何监听器；`voice.enabled:false` 不启动语音客户端、不发任何语音请求。

### 限制（v0）

- 只支持 60 秒内的短任务（插件自保 55 秒）；不做超过 60 秒的后台继续执行与事后汇报。
- 单轮问答：每次语音任务都是新会话，不延续上一句或用户当前会话的上下文。
- 不做流式播报（中台整段播报最终回答），不做多设备/多路并发（同一 source 一次一条）。
- 不监听端口。桌面系统通知：插件侧不调用任何桌面通知；宿主的审批/提问界面因语音作用域的答复者先接管而
  不会弹出。若 DSH 客户端本身对后台新会话有完成提醒，未发现可过滤的宿主钩子，以客户端行为为准（未实测）。

## 验证

三事件（v0.1.0 回归）：
- 让 DSH 干一件需要授权的事（例如带 `sandbox_permissions` 的越界写入）→ 板子出 silly 脸说
  「DSH需要你授权」。
- 让 DSH 用 `ask_user_question` 或退出计划模式 → 板子出 shocked 脸说「DSH需要你做出选择」。
- 随便聊完一轮 → 板子出 excited 脸说「DSH任务已完成」，说完自动回待机。
- 看日志确认：正常是 `[xiaozhi-notify] done → excited「DSH任务已完成」` 后跟
  `已推送 … {"ok":true,…}`；中台没起是 `推送失败：connect ECONNREFUSED …`。

语音呼名（v0.2.0，需中台已重启且 DSH 已重新加载插件）：
1. 启动日志出现 `[xiaozhi-voice] 轮询就绪：http://127.0.0.1:8003/api/voice-task/next（source=dsh，wait=20s，autoApprove=开）`。
   中台未起时只有一行 `中台不可达（…），退避重试`，不刷屏；中台起来后出现 `中台语音任务接口已恢复，继续轮询`。
2. 中台端点自检（key 取 `server.auth_key`，401=key 不对，404=中台还是旧代码或没重启）：
   `curl -sS -H "X-Notify-Key: <server.auth_key>" "http://127.0.0.1:8003/api/voice-task/next?source=dsh&wait=1"`
   无任务应为 `{"ok": true, "task": null}`。
3. 唤醒板子说「问一下 DSH 现在几点」→ 插件日志 `[xiaozhi-voice] 任务 … 已取到` → `已提交到会话 session-…`
   → `任务 … 完成（…s，… 字）` → `任务 … 已回传（ok=true，… 字）`；板子**只播一次**答案，没有
   「DSH任务已完成」或并列提示音；DSH 会话列表出现标题为 `语音：…` 的会话。
4. 说「DSH 帮我记一下明天开会」之类需要工具的任务 → 能完成；若触发审批，`autoApprove:true` 时日志出现
   `自动批准语音会话的授权请求（<工具>）` 并在时限内完成；设 `autoApprove:false` 时立即回传
   `ok=false，需要你授权，请到电脑上确认`，不干等 60 秒。
5. 日常手动会话回归：普通聊完一轮 → 「DSH任务已完成」；审批 → 「DSH需要你授权」；提问 → 「DSH需要你做出选择」；
   弹窗行为不变；子代理不推（默认）。
6. 中台停掉 8003 再起：插件退避重连、不抛异常，DSH 正常可用；中台恢复后语音链路自动恢复。
7. 超时：中台侧把 `dsh_bridge.timeout_seconds` 临时设 5，插件任务慢于 5 秒 → 板子播超时兜底；
   插件回传收到 404 只记一行 `回传失败（HTTP 404）：任务不存在或已过期`，无崩溃、不重复回传。
8. 轮询在途唯一：一次语音任务处理期间，中台日志不会出现第二条 `dsh` 取走记录。

## 说明

- **三句已进中台预缓存**：`config/assets/dsh_notify_{approval,clarify,done}.wav` 已生成（EdgeTTS
  `zh-CN-XiaoxiaoNeural`，24 kHz 单声道，与对话同音色），中台 `notifyHandle.py` 的
  `FIXED_NOTIFY_AUDIO` 已加三条映射，命中后直发音频、零外呼。改映射属服务端改动，**中台要重启
  才生效**；重新克隆后 wav 不在库里，跑 `tools/gen-notify-audio.py` 重生成（缓存缺失时中台
  自动回落实时合成，只会慢一两秒，不丢提醒）。
- 三事件推送是 fire-and-forget：失败不重试、不补发，避免板子离线时堆一沓过时提醒。
  语音任务回传也是失败不重试（不重放已取到的任务）。
- 板子忙（正在对话/说话）时中台排队等空闲，等不到就丢弃并记日志——这是中台的行为，不是插件的。
- 呼名别名（`dsh` / 迪艾斯 等）与 `dsh_bridge.enable/timeout_seconds` 都在中台
  `data/.config.yaml` 配，插件不做匹配；被识别成别的写法时反馈给中台补别名。
- 目录约定：`agent/<name>/` 按助手分家，Hermes 在 `agent/hermes/`，DSH 在 `agent/DSH/`。
- 版本：0.2.0（2026-12-17，新增语音呼名转 DSH）；0.1.0（三事件提醒推送）。
