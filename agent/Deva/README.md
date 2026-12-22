# agent/Deva — Deva 侧接入件

Deva 桌面端的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话）；
**v0.3.0 起另含「问一下 Deva …」语音呼名**：板子唤醒说出内容后，问题经中台投给
本目录的常驻桥，由桥通过 Deva 内置的「手机版」远程通道发起一轮独立会话取回最终
回答，中台只播答案一声。

| 事件 | 板子表现 | 中台表情 | 观测点（会话落盘） |
|---|---|---|---|
| 需要授权（审批卡） | 「Deva需要你授权」 | silly | assistant 块 `tool_use.name == ask_user`，`input.questions[].intent.kind == "approval"`，且卡未被回答 |
| 需要你做选择 | 「Deva需要你做出选择」 | shocked | assistant 块 `tool_use.name == ask_user`（普通提问），且卡未被回答 |
| 一轮任务完成 | 「Deva任务已完成」 | excited | 回合收尾：末条 assistant **纯文本**（不含 tool_use）且带正文 |

## 为什么是轮询会话落盘（不是 hook / 插件）

Deva 桌面端**没有 hook 或插件挂载点**：主进程（`resources/app.asar` 的 `out/main/index.js`）
全部 `ipcMain` 频道里没有 hook/事件外发通道，也没有 DSH 那样的插件包格式或 CLI 自动化入口
（2026-12-22 对当前安装版本逐一核查）。但它把**每个会话明文落盘**：

```
%USERPROFILE%\.deva\data\chats\sess_*.json
```

结构：`{ id, title, personaId, model, messages: [...] }`，消息块 `{ role, content: [ {type:"text"|"tool_use"|"tool_result", ...} ] }`
（user 的 `content` 也有整条字符串的形态，判定同口径处理）。

**判定口径（v0.2.0，整改单 M1/M2）**：

- **按新增消息增量判定**：watcher 给每份会话文件记「已消费位点」（消息数），文件变更时只对
  位点之后的新增消息判定一次；不按当前状态整体重判——否则旧状态被重放成新事件（用户刚发
  下一条、本轮未回复时，上一轮的完成消息挂在尾部，任何文件变更都会再推一次 done）。
- **中间旁白不算完成**：Deva 回合中落的 assistant 消息通常是「text + tool_use」一起落盘
  （过程旁白 + 工具调用），只有回合真正收尾才是纯文本尾条。`done` 必须尾条 assistant
  **不含 tool_use** 且带正文。
- **审批/提问只推「待答」**：`ask_user` 卡发出且其后没有 user 消息（答案未落盘）才推；
  答案落盘、回合越过卡都不是事件。同一事件位点只消费一次。
- **落盘事件天然合并**：宿主一次落盘写整批块，事件按「文件变更批次」合并；8 秒去重
  （`%TEMP%\deva-notify-state.json`）按 kind 跨会话兜底，仅防 watcher 重启补扫等边缘重复，
  正常判定不应依赖它。
- **会话压缩回退**：宿主压缩长会话时把 `messages` 重写成「⟦deva:compaction⟧ 摘要 + 近期
  消息」，消息数骤减、位点反超长度——watcher 检测到位点 > 消息数就把位点重置到当前末尾、
  不推送（压缩摘要不是新事件），压缩后的首个事件按新位点正常判定。

不推的场景（对照 agent/README.md §1「子代理、cron、gadget 会话与取消/失败的一轮一律不推」）：

- **子代理**：子代理会话不在 `chats/` 落盘（宿主只在 `data/subagents/` 存索引摘要，且本轮无
  真实用户输入，`hasUserText` 过滤）；`run_subagent` 的前后台轮次同此。
- **定时任务（cron）**：任务会话 id 固定 `task-` 前缀（宿主主进程 `sessionId: \`task-${id}\``），
  整份跳过——`task.prompt` 直发进 user 消息，长得和用户输入一样，`hasUserText` 拦不住它。
- **项目成员**：成员会话同样没有用户真实输入轮次，同上过滤。
- **取消/报错的一轮**：宿主 abort 不追加纯文本收尾，不会误报 done。（例外：工具被拒/失败后
  宿主会补一条纯文本说明，按完成播——这是宿主的正常收尾形态。）
- **语音任务会话（v0.3.0）**：见下文「语音呼名转 Deva」的静默机制。

## 安装

前置：中台在线（项目根 `tools\start.bat` 双击即起，约 30 秒起完）；密钥自动从中台
`xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml` 的 `server.auth_key` 读取
——**密钥不进仓库，也不用手工填**。

```powershell
cd <repo>
node agent\Deva\install.mjs                # 写 Startup 自启并立即拉起 watcher 与语音桥
node agent\Deva\install.mjs --no-start     # 只写自启，下次登录生效
node agent\Deva\install.mjs --dry-run      # 先看会写成什么样
node agent\Deva\install.mjs --uninstall    # 停掉 watcher/语音桥并删除自启
```

不想自启可手动常驻：`node agent\Deva\watcher.mjs`、`node agent\Deva\voice-bridge.mjs`
（各带单实例锁，重复拉起的新实例自己退出）。

## 验证

```powershell
# 1) 链路自检：板子应出 excited 脸说「Deva任务已完成」
node agent\Deva\notify.mjs --selftest

# 1b) 手动推指定话术：--push approval / question / done
node agent\Deva\notify.mjs --push approval

# 2) 配置自检：看会话目录、密钥来源、推送目标
node agent\Deva\watcher.mjs --check

# 3) 判定自检：不推送，只看这份会话文件会被判成什么
type 会话文件.json | node agent\Deva\notify.mjs --explain
```

真实触发（装完、正常对话里）：

- 让 Deva 用 `ask_user` 问你一个带审批的问题（比如让它做一件需要你批准的操作）→ 板子出
  silly 脸说「Deva需要你授权」。
- 让它问你一个普通问题（做选择）→ 板子出 shocked 脸说「Deva需要你做出选择」。
- 随便聊完一轮 → 板子出 excited 脸说「Deva任务已完成」，说完自动回待机。

看日志：`DEVA_NOTIFY_DEBUG=1` 时三事件判定与 HTTP 结果写进 `%TEMP%\deva-notify.log`
（`[xiaozhi-notify]`），语音桥写 `%TEMP%\deva-voice.log`（`[xiaozhi-voice]`）；
中台没起是 `推送失败：connect ECONNREFUSED …`。

## 配置（环境变量，全都有缺省）

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEVA_NOTIFY_URL` | `http://127.0.0.1:8003/api/notify` | 中台通知接口 |
| `DEVA_NOTIFY_KEY` | 空 | 直接给密钥（优先于下面的文件） |
| `DEVA_NOTIFY_KEY_FILE` | 空 | 含 `auth_key:` 的 yaml；空则用仓库内中台那份 |
| `DEVA_NOTIFY_DEVICE_ID` | 空 | 多台板子同时在线时必填 |
| `DEVA_NOTIFY_TIMEOUT_MS` | `1500` | 单次 POST 超时 |
| `DEVA_NOTIFY_POLL_MS` | `800` | watcher 轮询间隔 |
| `DEVA_NOTIFY_BACKFILL` | 空 | `1` = 启动基线期解析失败的会话文件，改为按位点 0 补判一轮（会推历史事件，仅排查用）；正常解析的既有会话不补扫（重启不补播） |
| `DEVA_NOTIFY_DEBUG` | 空 | `1` 开启调试日志（watcher 与语音桥共用开关） |
| `DEVA_NOTIFY_DEBUG_LOG` | `%TEMP%\deva-notify.log` | watcher 调试日志路径 |
| `DEVA_NOTIFY_DRY_RUN` | 空 | `1` 时只打印 payload，不发请求 |
| `DEVA_HOME` | `~/.deva` | Deva 主目录（与宿主 `getDevaHome` 同名覆盖） |
| `DEVA_NOTIFY_NODE` | 当前 node | install 写进自启 VBS 的 node 路径 |
| `DEVA_VOICE_ENABLED` | 开 | `0` 关闭语音呼名客户端（不影响三事件推送） |
| `DEVA_VOICE_WAIT_SECONDS` | `20` | 取任务长轮询挂起秒数（1–25） |
| `DEVA_VOICE_BUDGET_MS` | `55000` | 单条语音任务预算（超时回 `ok:false`「超时」并释放中台 inflight） |
| `DEVA_VOICE_POLL_MS` | `1000` | 等回答期间轮询会话落盘的间隔 |
| `DEVA_VOICE_AUTO_APPROVE` | **关** | `1` = 语音会话出现审批/提问卡时自动应答（见下文风险） |
| `DEVA_VOICE_AUTO_APPROVE_TEXT` | 见代码 | autoApprove 开时塞进卡片自由文本框的应答内容 |
| `DEVA_VOICE_PERSONA` | 空 | 语音会话用的 persona id（空 = 桌面默认角色） |
| `DEVA_VOICE_REMOTE_WS` | `ws://127.0.0.1:17800/ws` | Deva 手机版远程通道地址 |
| `DEVA_VOICE_REMOTE_KEY_FILE` | `agent/Deva/.remote-key` | 配对产物（设备 id + key）落盘位置 |
| `DEVA_VOICE_STATE_DIR` | `%TEMP%` | 语音桥锁文件与静默标记所在目录 |

## 说明

- **三句固定话术缓存**：`config/assets/deva_notify_{approval,clarify,done}.wav` 已生成
  （EdgeTTS `zh-CN-XiaoxiaoNeural`，24 kHz 单声道，与对话同音色）。中台侧已接线
  （`notifyHandle.py` 的 `FIXED_NOTIFY_AUDIO` / `FIXED_NOTIFY_AGENTS` 已含 Deva 三条/一行，
  改完要重启中台）：缓存缺失时中台回落实时合成，只慢一两秒；重新克隆后 wav 不在库里，
  跑 `tools/gen-notify-audio.py` 重生成。
- 推送是 fire-and-forget：失败不重试、不补发，避免板子离线时堆一沓过时提醒。
- 同一个 kind 8 秒内只推一次（`%TEMP%\deva-notify-state.json`），且**按 kind 跨会话**——
  两个会话同秒各收尾一轮只喊一声。这是已知设计（M1/M2 修好后仅剩边缘兜底作用）。
- 板子忙（正在对话/说话）时中台排队等空闲，等不到就丢弃并记日志——这是中台的行为，不是插件的。
- **推送时机比 hook 式接入慢半拍**：宿主回合落盘才产生文件变更，watcher 轮询间隔默认 800ms，
  合计通常 1–2 秒内到板子；提醒场景可接受。
- watcher 只读会话文件，**不写 `~/.deva`**；单实例锁在 `%TEMP%\deva-notify-watcher.lock`
  （30 秒无刷新视为死锁可接管，`DEVA_NOTIFY_LOCK_FILE` 可覆盖），进程退出自动清理。
- Deva 升级若改变落盘结构（`messages`/`tool_use` 字段变化），watcher 判不出事件、安静地
  不推送——不会误报；用 `--explain` 核对新结构后调整 `classify()`。
- **目录约定**：`agent/<name>/` 按助手分家，Hermes 在 `agent/hermes/`，DSH 在 `agent/DSH/`，
  WorkBuddy 在 `agent/WorkBuddy/`，Deva 在本目录。

## 语音呼名转 Deva（v0.3.0）

### 通道调研结论（§0，写死在这里）

Deva 桌面端 0.1.18（`C:\Users\black_samurai\Documents\code\AIGC\Deva\Deva.exe`，Electron，
asar 主进程 `out/main/index.js`）逐一核查过五种外部驱动通道（2026-12-22，解包 asar 只读核实）：

| 通道 | 结论 |
|---|---|
| CDP 远程调试（`--remote-debugging-port`） | **不可行**：当前没开，且应用用默认 user-data-dir，新版 Chromium 拒绝这种组合的 CDP；加开关还需重启 |
| 会话落盘反向驱动（写 chats 让宿主执行） | **不可行**：宿主对 chats/tasks 目录没有任何 fs.watch（仅 skills 目录有），写文件不会被读到 |
| `deva://` 深链协议 | **不存在**：无 `setAsDefaultProtocolClient`，second-instance 只弹窗 |
| 定时任务文件（`~/.deva/tasks.json`） | **半可靠**：宿主启动时读一次、运行中不重读——每条任务都要重启，无法实时；只能常驻定时任务轮询信箱（延迟 30–45s、每分钟空跑一轮模型），放弃 |
| **内置「手机版」远程服务** | **采用**：设置里配对一次后主进程常驻监听 `0.0.0.0:17800`（HTTP+WS），`send` 帧走 `sendMessage→startTurn(…, "remote")`，与桌面输入同一执行路径；回答明文落盘 chats，与三事件观测同源 |

「手机版」通道协议为端到端加密（X25519 + HKDF-SHA256 + ChaCha20-Poly1305，握手 challenge
`deva-e2e/1|<kind>|<id>|`，两方向独立计数器 nonce），`voice-remote.mjs` 全部用 Node 内置
`node:crypto` 与全局 WebSocket 实现，零第三方依赖。

### 配对（一次性，约 5 次点击）

1. Deva 设置 → 「Deva 手机版」→ 添加/启用，方式选**局域网**；
2. 点「扫码」后点「**复制链接**」（得到形如
   `http://192.168.1.3:17800/#d=…&p=<ticketId>.<secret>&n=…` 的文本；**2 分钟内有效、一次一用**）；
3. 2 分钟内跑：

```powershell
node agent\Deva\voice-bridge.mjs --pair "<粘贴刚才复制的链接>"
```

成功后设备凭据（32 字节 key）写进 `agent/Deva/.remote-key`（已在 .gitignore，只留本机）；
此后语音桥每次任务都自动 resume，无需再扫码。设备被删/换机后重新 `--pair`。

### 链路与实现

```
板子「问一下 Deva 现在几点」
  → 中台 voice_agents.deva（mode: queue）登记任务
  → voice-bridge.mjs 长轮询 GET /api/voice-task/next?source=deva 取走
  → ws resume → new（独立会话，sid 客户端自造，匹配宿主 PHONE_SID_RE）→ send(task.text)
  → 轮询会话落盘（复用 notify.mjs 的 classify() 判收尾/审批卡——盘上文件就是 watcher
    看到的同一事实源，口径与三事件完全一致）
  → 取末条 assistant 纯文本 POST /api/voice-task/reply → 中台播报（只播一次）
```

- 呼名与内容裁剪在中台做（`voice_agents.deva.names`），客户端不做名字匹配；
  `task.text` 原样提交，客户端不再加提示。
- 每条任务一个全新远程会话，收尾后归档（Deva 会话列表不留一串「语音：…」）。
- 中台 60 秒等回传；本地预算 55 秒（`DEVA_VOICE_BUDGET_MS`）是硬上限：handshake/new/send
  三段等待都按剩余预算钳制，归档等收尾动作放在回传之后；到点 stop 会话并回
  `ok:false`「超时」——**所有失败路径都会回传一次**，释放中台 inflight（计划书 §5.7）。
- 中台不可达按 2s → 5s 退避重试；已取到但回传失败的任务不重试（宁可漏，不重播）。

### 语音轮次静默（§4.3）

语音会话一旦落盘，watcher 会判出 done 甚至 approval/question，抢在答案前播固定话术。
处理：voice-bridge 在提交前把会话 id 写进 `%TEMP%\deva-voice-sessions.json`（有效期
5 分钟），watcher 对标记会话**不推三事件、只把位点持续消费到末尾**；回传后归档、再等
≥ 2 个 watcher 轮询间隔（`DEVA_NOTIFY_POLL_MS`，默认 800ms → 等 1.6 秒）让位点消费到末尾，
之后才解除标记，旧轮次不会重放成 done。语音桥进程被杀时残留标记按 TTL
自然失效。验收口径：说「问一下 Deva 现在几点」，板子**只有答案一声**。

### 审批与提问（§4.4）

远程发起的轮次**不是**无人值守（宿主 `unattended = scheduled || taskAsk`，remote 不在
其中），`ask_user` 卡可能出现，没人点就是干等：

- 缺省（`DEVA_VOICE_AUTO_APPROVE` 关）：检出卡片立即 `stop` 这轮，回
  `ok:false, error:"需要你授权/选择，请到电脑上确认"`——板子播兜底话术，不挂 60 秒。
- `DEVA_VOICE_AUTO_APPROVE=1`：经 `action` 帧（`k:"ask"`，`form.q0_text` 自由文本）替用户
  应答后继续跑，应答内容默认「请自行做出最稳妥、可逆的选择并继续…」（可
  `DEVA_VOICE_AUTO_APPROVE_TEXT` 覆盖）。
- **风险提示**：autoApprove 开着时，能对着板子麦克风说话的人就能让 Deva 在语音会话里
  执行操作（写文件/跑命令都在 Deva 权限内）。日常桌面会话的审批策略不受影响。

### 自测（mock 端到端）

mock 中台 + mock 桌面（`%TEMP%\deva-voice-test\`，不入仓库）覆盖：配对→resume→取任务→
new/send→落盘判定→回传、审批卡（关/开 autoApprove）、超时、401、watcher 静默与解除后
不重放。19/19 通过（2026-12-22）。

### 限制（v0 与前三路同口径）

- 不做流式播报、不做多轮上下文续接（每条任务独立会话，问完即归档）、不做超过 60 秒的长任务。
- 真机识别出 `voice_agents.deva.names` 以外的写法时，把原文补进中台配置的 `names` 或
  `asr_corrections`，客户端不做匹配。
- action 卡片的 `value/form` schema 逆向自 0.1.18 的 asar；Deva 升级若改协议（帧结构、
  端口、加密参数），`--check` 的 resume 探测会失败，届时按新版本重新核对 asar。
- 语音会话用桌面默认 persona/模型；模型响应慢时 55 秒预算可能吃紧（超时播「这次没来得及回」）。

- 版本：0.3.0（2026-12-22，语音呼名转 Deva：`voice-remote.mjs` 手机版远程通道协议实现、
  `voice-bridge.mjs` 长轮询客户端与远程执行器、`voice-sessions.mjs` 跨进程静默标记、
  watcher 语音会话静默 + 位点消费、install 双进程自启、mock 端到端 19/19）。
  0.3.1（2026-12-22，muse v0.3.0 评审整改：语音任务预算改为硬上限（handshake/new/send
  按剩余时间钳制、归档挪到回传后）、静默解除等待对齐 watcher 轮询间隔（≥2 倍）、
  listing 型 user 消息不再把未答审批卡判成已答）。
  0.2.1（2026-12-22，第二轮整改 R1–R6：会话压缩位点回退、空白 text 块过滤、
  头注释/BACKFILL 文档对齐、单次 stat、卸载时 kill 失败保留自启）。0.2.0（2026-12-22，
  整改 M1/M2/M3：纯文本收尾才算完成、按新增消息增量判定、字符串型 user 输入纳入交互
  判定；Minor：快照先记、锁 wx+复核、taskkill 失败不删锁、裸跑打印用法）。
  0.1.0（三事件提醒推送）。
