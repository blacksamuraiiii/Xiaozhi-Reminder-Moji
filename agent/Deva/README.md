# agent/Deva — Deva 侧接入件

Deva 桌面端的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话）。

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

## 安装

前置：中台在线（项目根 `tools\start.bat` 双击即起，约 30 秒起完）；密钥自动从中台
`xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml` 的 `server.auth_key` 读取
——**密钥不进仓库，也不用手工填**。

```powershell
cd <repo>
node agent\Deva\install.mjs                # 写 Startup 自启并立即拉起 watcher
node agent\Deva\install.mjs --no-start     # 只写自启，下次登录生效
node agent\Deva\install.mjs --dry-run      # 先看会写成什么样
node agent\Deva\install.mjs --uninstall    # 停掉 watcher 并删除自启
```

不想自启可手动常驻：`node agent\Deva\watcher.mjs`（单实例锁，重复拉起的新实例自己退出）。

## 验证

```powershell
# 1) 链路自检：板子应出 excited 脸说「Deva任务已完成」
node agent\Deva\notify.mjs --selftest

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

看日志：`DEVA_NOTIFY_DEBUG=1` 时每次判定与 HTTP 结果写进 `%TEMP%\deva-notify.log`
（正常是 `推送 done → excited「Deva任务已完成」` 后跟 `HTTP 202 {"ok":true,…}`；
中台没起是 `推送失败：connect ECONNREFUSED …`）。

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
| `DEVA_NOTIFY_DEBUG` | 空 | `1` 开启调试日志 |
| `DEVA_NOTIFY_DEBUG_LOG` | `%TEMP%\deva-notify.log` | 调试日志路径 |
| `DEVA_NOTIFY_DRY_RUN` | 空 | `1` 时只打印 payload，不发请求 |
| `DEVA_HOME` | `~/.deva` | Deva 主目录（与宿主 `getDevaHome` 同名覆盖） |
| `DEVA_NOTIFY_NODE` | 当前 node | install 写进自启 VBS 的 node 路径 |

## 说明

- **三句固定话术缓存**：`config/assets/deva_notify_{approval,clarify,done}.wav` 已生成
  （EdgeTTS `zh-CN-XiaoxiaoNeural`，24 kHz 单声道，与对话同音色）。**中台侧接线进行中**
  （`notifyHandle.py` 的 `FIXED_NOTIFY_AUDIO` / `FIXED_NOTIFY_AGENTS` 加 Deva 三条/一行，
  见 `notes/任务计划-Deva接入-20261222.md`，改完要重启中台）：接线落地前推送仍可用，缓存
  缺失时中台回落实时合成，只慢一两秒；重新克隆后 wav 不在库里，跑 `tools/gen-notify-audio.py`
  重生成。
- 推送是 fire-and-forget：失败不重试、不补发，避免板子离线时堆一沓过时提醒。
- 同一个 kind 8 秒内只推一次（`%TEMP%\deva-notify-state.json`），且**按 kind 跨会话**——
  两个会话同秒各收尾一轮只喊一声。这是已知设计（M1/M2 修好后仅剩边缘兜底作用）。
- 板子忙（正在对话/说话）时中台排队等空闲，等不到就丢弃并记日志——这是中台的行为，不是插件的。
- **推送时机比 hook 式接入慢半拍**：宿主回合落盘才产生文件变更，watcher 轮询间隔默认 800ms，
  合计通常 1–2 秒内到板子；提醒场景可接受。
- watcher 只读会话文件，**不写 `~/.deva`**；单实例锁在 `%TEMP%\deva-notify-watcher.lock`
  （30 秒无刷新视为死锁可接管），进程退出自动清理。
- Deva 升级若改变落盘结构（`messages`/`tool_use` 字段变化），watcher 判不出事件、安静地
  不推送——不会误报；用 `--explain` 核对新结构后调整 `classify()`。
- **目录约定**：`agent/<name>/` 按助手分家，Hermes 在 `agent/hermes/`，DSH 在 `agent/DSH/`，
  WorkBuddy 在 `agent/WorkBuddy/`，Deva 在本目录。
- 版本：0.2.1（2026-12-22，第二轮整改 R1–R6：会话压缩位点回退、空白 text 块过滤、
  头注释/BACKFILL 文档对齐、单次 stat、卸载时 kill 失败保留自启）。0.2.0（2026-12-22，
  整改 M1/M2/M3：纯文本收尾才算完成、按新增消息增量判定、字符串型 user 输入纳入交互
  判定；Minor：快照先记、锁 wx+复核、taskkill 失败不删锁、裸跑打印用法）。
  0.1.0（三事件提醒推送）。
