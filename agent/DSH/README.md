# agent/DSH — DSH（DeepSeek Harness）侧接入件

DSH 桌面端的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话）。

| 事件 | 板子表现 | 中台表情 | 挂载点 |
|---|---|---|---|
| 需要授权（沙箱提权、危险操作） | 「DSH 需要你授权」 | silly | `approval/request` waterfall |
| 需要你做选择（含计划评审） | 「DSH 需要你做出选择」 | shocked | `user-questions/request` waterfall |
| 一轮任务完成 | 「DSH 任务已完成」 | excited | `turn/end`（`completed`） |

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
   profile 里是 `link:` 指向本目录，改代码后重启 DSH 生效。
3. 前提：中台在线（项目根 `tools\start.bat` 双击即起，约 30 秒起完）。密钥自动从中台
   `xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml` 的 `server.auth_key` 读取
   ——**密钥不进仓库，也不用手工填**。

## 配置项（在插件行的 config 里覆盖，缺省值见 `index.js`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉即不注册任何监听器 |
| `url` | `http://127.0.0.1:8003/api/notify` | 中台通知接口 |
| `key` | 空 | 直接给密钥（优先于 `keyFile`） |
| `keyFile` | 空 | 给一份含 `auth_key:` 的 yaml；空则用仓库内中台那份 |
| `deviceId` | 空 | 多台板子同时在线时必填 |
| `kind` | `speak` | `speak` 出声 / `silent` 只出脸 + 字幕 |
| `timeoutMs` | `2000` | 单次 POST 超时 |
| `includeSubagents` | `false` | 子代理会话是否也推 |
| `events` | 全 `true` | `{approval, question, done}` 分别开关 |
| `texts` | 三句固定话术 | `{approval, question, done}` 改写话术 |
| `emotions` | `silly/shocked/excited` | `{approval, question, done}` 改表情 |

密钥解析顺序：`config.key` → `config.keyFile` → 中台自家 `data/.config.yaml`（按包位置推出
`<repo>/agent/DSH/../../xiaozhi-esp32-moji-server/…`）。三者都找不到时只警告一次，之后静默。

## 验证

- 让 DSH 干一件需要授权的事（例如带 `sandbox_permissions` 的越界写入）→ 板子出 silly 脸说
  「DSH 需要你授权」。
- 让 DSH 用 `ask_user_question` 或退出计划模式 → 板子出 shocked 脸说「DSH 需要你做出选择」。
- 随便聊完一轮 → 板子出 excited 脸说「DSH 任务已完成」，说完自动回待机。
- 看日志确认：正常是 `[xiaozhi-notify] done → excited「DSH 任务已完成」` 后跟
  `已推送 … {"ok":true,…}`；中台没起是 `推送失败：connect ECONNREFUSED …`。

## 说明

- **三句已进中台预缓存**：`config/assets/dsh_notify_{approval,clarify,done}.wav` 已生成（EdgeTTS
  `zh-CN-XiaoxiaoNeural`，24 kHz 单声道，与对话同音色），中台 `notifyHandle.py` 的
  `FIXED_NOTIFY_AUDIO` 已加三条映射，命中后直发音频、零外呼。改映射属服务端改动，**中台要重启
  才生效**；重新克隆后 wav 不在库里，跑 `agent/DSH/gen-notify-wav.sh` 重生成（缓存缺失时中台
  自动回落实时合成，只会慢一两秒，不丢提醒）。
- 推送是 fire-and-forget：失败不重试、不补发，避免板子离线时堆一沓过时提醒。
- 板子忙（正在对话/说话）时中台排队等空闲，等不到就丢弃并记日志——这是中台的行为，不是插件的。
- 目录约定：`agent/<name>/` 按助手分家，Hermes 在 `agent/hermes/`，DSH 在 `agent/DSH/`。
