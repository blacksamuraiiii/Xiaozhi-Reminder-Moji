# 小智配置中台

给 Xiaozhi-Reminder-Moji 中台用的单页配置面板。参考官方管理台角色配置页（RoleConfig）的分区与模式，但**不部署**官方那套 manager-api/manager-web（要 MySQL + Redis + Java，太重），也不换服务端。

- 零构建：单个静态 `index.html` + 原生 JS，不引 CDN、不引框架。
- 零数据库、零新服务：后端 `admin.py` 只用 Python 标准库 + PyYAML。
- 只绑本机：`127.0.0.1:8004`（能改 API key、能重启中台/relay，绝不对外暴露）。
- 5 个标签页：USB 连接 / 消息中台 / 模型与工具 / 提示词、唤醒回复与唤醒词 / 备份。

## 启动

在 WSL 里，用中台同一个 venv 的 Python（PyYAML 已在中台依赖里）：

```bash
cd <伞形仓库>   # 例如 ~/Xiaozhi-Reminder-Moji
~/.venvs/xiaozhi-server/bin/python tools/admin/admin.py
```

打开 http://127.0.0.1:8004/ 。

启动时会打印实际用的路径（中台目录、主配置、用户配置、override 文件、relay 配置、下拉候选来源）。按 `Ctrl+C` 停止。

## 配置文件路径

面板**不直接改**中台的 `data/.config.yaml`（PyYAML 重写会丢注释），只读写自己拥有的两个小文件：

```
<中台>/data/.config.admin.yaml   # 中台配置覆盖文件，不入库
<伞形仓库>/tools/relay-config.json  # USB relay 启动参数，不入库
```

- 中台 `load_config()` 读完主配置后，若 override 文件存在则深合并覆盖同名键；文件不存在时行为与现在完全一致。
- relay 参数是 JSON（不是 YAML）：PowerShell 用 `ConvertFrom-Json` 原生就能读，YAML 得另装模块。`moji-start.ps1` 从它读参数拼 relay 命令行。

路径解析优先级：

1. 环境变量 `XIAOZHI_ADMIN_CONFIG`（override 文件完整路径）
2. 环境变量 `XIAOZHI_SERVER_DIR`（中台根目录）→ `<它>/data/.config.admin.yaml`
3. 从本文件推导：`<伞形仓库>/xiaozhi-esp32-moji-server/main/xiaozhi-server/`（要求子模块已检出；Python 服务端在子模块里的 `main/xiaozhi-server/`，`config.yaml` 与 `data/` 都在那层）

relay 配置：环境变量 `XIAOZHI_RELAY_CONFIG` > `<伞形仓库>/tools/relay-config.json`。

推导不到会启动失败并提示设环境变量，例如：

```bash
XIAOZHI_SERVER_DIR=/home/you/xiaozhi-esp32-moji-server/main/xiaozhi-server \
    ~/.venvs/xiaozhi-server/bin/python tools/admin/admin.py
```

## 5 个标签页

| 标签 | 管什么 | 保存后重启谁 |
|---|---|---|
| USB 连接 | relay 启动参数（port / vid / pid / target / path / device-id / sub / log-level / log-file）+ 「重连 USB」「USB 链路复位」两个按钮 | relay（会连带重启中台） |
| 消息中台 | 队列策略 6 个数字（queue_depth / item_ttl_seconds / offline_retry_delay / max_attempts / idle_wait_seconds / speak_timeout_seconds）+ 通知拼接音频（3 条动作 + n 条 agent 名）+ /api/notify 鉴权状态 | 中台 |
| 模型与工具 | `selected_module` 下拉（VAD/ASR/LLM/VLLM/TTS/Memory/Intent，选项取自 `config.yaml` 实际存在的提供方）+ LLM（仅 ChatGLMLLM：model_name / api_key / url）+ TTS（仅 EdgeTTS：voice）+ ASR（仅 FunASR：model_dir / language）+ Memory（mem_local_short 时可配 llm）+ Tools（`Intent.function_call.functions` 复选） | 中台 |
| 提示词、唤醒回复与唤醒词 | 唤醒回复（`wakeup_replies`：启用开关 + 四句预设）+ 系统提示词 `prompt`、`system_error_response`、`end_prompt.enable`、`end_prompt.prompt` + 唤醒词 `enable_wakeup_words_response_cache`、`wakeup_words`（每行一个） | 中台 |
| 备份 | 覆盖文件的备份列表（最近 5 个）+ 恢复按钮 | 恢复后重启中台 |

`server.auth_key` 和其他没列的配置项不在页面上，改它们请直接改配置文件。

## 全局保存与切签不丢改动

- **顶栏固定在所有标签之上**：标题、“未保存更改”指示、重启提示、重置/保存/保存并重启按钮，不随标签切换消失。
- **保存是全局的**：点一次保存，保存的是全部 6 个标签的改动，不是当前标签的。没有每标签各一个保存按钮。
- **切标签不丢未保存的修改**：所有标签的内容区都在 DOM 里（切换只改显示不改状态），改了 A 标签的字段、切到 B 再切回 A，改动还在。
- **只提交改动过的键**：面板只把用户改过的键写进 override 文件，没碰过的键不写入（保持 override 文件最小、不污染）。改一个字段保存后，override 文件里只多该字段。
- **“未保存更改”指示是全局的**：任何一个标签里改了字段，顶栏就亮起“● 未保存更改”；保存成功后灭；点“重置”也灭。
- **重置 = 回到上次保存的状态**：把全部 6 个标签恢复成 `GET /api/config` 与 `GET /api/relay-config` 刚取到的值，不是清空。
- **重启提示按实际改动来**：保存成功后按本次实际改动的区提示——改了 USB 连接提示“请重启 relay”，改了其他区提示“请重启中台”，两者都改了提示“请重启 relay 与中台”。不只写一句含糊的“需重启”。“保存并重启”会按实际改动自动重启（两者都改了只调一次整条链重启）。

## 保存与生效

- 点「保存」：写回覆盖文件（中台配置）与 relay 配置文件，页面提示已保存内容与要重启的对象，并给重启按钮。
- 点「保存并重启」：保存后自动按实际改动重启（relay 和/或中台）。
- 写覆盖文件前，若旧文件存在会先备份为 `.bak.<YYYYMMDD-HHMMSS>`（同目录）。relay 配置文件不做 .bak 备份（文件小、面板随时可重写回默认值）。
- 备份标签列出最近 5 个备份，每个带“恢复”按钮；恢复会把备份写回当前配置（写前先备份当前文件，恢复本身也可撤销），恢复后提示重启中台。
- 重启中台调 `tools/moji-restart.ps1`（停 → 等 8000 端口释放 → 起）；重启 relay 调 `moji-stop.ps1` + `moji-start.ps1`。WSL 里调 ps1 若失败，页面会给出手动执行的确切命令，不假装重启成功。注意：停/起脚本是整条链的，重启 relay 会连带重启中台。

## 校验（客户端 + 服务端双重）

- 保存前页面先校验：数字要在合理范围（队列深度 ≥1、TTL ≥1 秒、重试次数 0~10、端口概念不适用 relay 但 target 必须是 ws:///wss://、path 必须以 / 开头）；必填项不能为空；URL 要像 URL。非法值直接拦截并提示，不写文件。
- `admin.py` 再校验一遍白名单与类型/范围，非法值返回 400 + 具体错误信息，不 500、不静默丢弃。

## api_key 打码规则

- `GET /api/config` 返回的 api_key 只留首尾各 2 位，中间用 `*`（太短则全打码）；真实 key 永不经接口返回。
- 前端输入框里显示的就是打码值；不改它，保存时不覆盖原值；改成新值才会写入覆盖文件。
- 注意：打码是按**生效值**（主配置 + 覆盖合并后）算的；若主配置里的 key 本身就是占位文本，打码显示的也是占位文本的打码。

## 唤醒回复预设

`wakeup_replies` 四句（默认：`我在` / `网络已断开` / `LLM不可用` / `TTS不可用`）：

- 服务端按健康状态选一句播对应的缓存音频（见 `IMPLEMENTATION_NOTES.md`）。
- 四句的缓存音频由服务端在联网时预生成、放 `config/assets/wakeup_reply_<key>.wav`，断网时直接播缓存，不现调 TTS。
- `enable` 关掉则**不播唤醒回复**，唤醒词当作普通话语交给 LLM（不回到随机回复）。
- 整个 `wakeup_replies` 键缺失时，行为与现在一致（播原有随机缓存回复，9 句老文案）；键存在但个别句缺失时，用上面 4 句默认补。

## 消息中台

- 队列策略 6 个数字走中台 admin override 文件（与唤醒回复同一机制），没有配置时用服务端内置默认值（64 / 120 秒 / 5 秒 / 2 次 / 60 秒 / 120 秒），保持向后兼容。
- 通知拼接音频：预生成 **3 条动作**（任务已完成 / 需要你授权 / 需要你做出选择）+ **每个 agent 一条名字**（Hermes / DSH / WorkBuddy …），服务端收到「<agent><动作>」时首次用 ffmpeg 拼一条并缓存到 `config/assets/combo_*.wav`，之后直接播。总量 n+3 条，不再是 n×3。新增 agent：面板「消息中台」里加一行名字与名字音频，重跑 `tools/gen-notify-audio.py` 生成名字音频。
- agent 名必须与 hook 发来的文本前缀逐字一致（`Hermes ` 带空格，`DSH` / `WorkBuddy` 不带）；动作文本由服务端动作表匹配，改了动作文本要同步改 hook。
- 生成脚本：`~/.venvs/xiaozhi-server/bin/python tools/gen-notify-audio.py [--voice zh-CN-XiaoxiaoNeural]`，输出到中台 `config/assets/`（需联网，EdgeTTS 合成 + ffmpeg 转 24 kHz 单声道）。
- 鉴权：`/api/notify` 用 `server.auth_key`（`X-Notify-Key`）。面板上不显示、不编辑这个 key 的值，只显示一个状态（已配置/未配置）。未配置时 hook 推送会 503，请在 `data/.config.yaml` 里固定 `server.auth_key`。

## USB 连接

relay 启动参数（`tools/relay-config.json`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| port | （空=自动） | 串口；留空按 VID:PID 自动找 |
| vid | 0x303A | 板子 USB 厂商 ID |
| pid | 0x1001 | 板子 USB 产品 ID |
| target | ws://127.0.0.1:8000 | 中台 WebSocket 地址 |
| path | /gadget | 设备没报路径时 relay 替它问的路径 |
| device-id | （空=不传） | 板子 hello 里没有 device-id 时 relay 替它补 |
| sub | （空=不传） | WebSocket 子协议；只有板子要求时才填 |
| log-level | INFO | DEBUG/INFO/WARNING/ERROR |
| log-file | （空=时间戳文件） | 填了就写指定路径（Windows 绝对路径） |

`moji-start.ps1` 从该文件读参；文件缺失或解析失败用内置默认（与原来硬编码一致）。`moji-stop.ps1` 也从它读 target 找进程，改了 target 也停得掉（target 刚改过、旧进程还在用旧 target 时，兜底按脚本名再匹配一次）。

页内两个按钮：

- **重连 USB（重启 relay）**：调 `POST /api/restart-relay`，即 `moji-stop.ps1` + `moji-start.ps1`，免管理员、几秒，解决大多数掉线。
- **USB 链路复位（需管理员）**：调 `POST /api/usb-reset`，跑 `tools/usb_hub_reset.ps1`（pnputil 重启 hub 面），专治设备节点卡死（重插、重启 relay 都无效）。会短暂断开这台机器的所有 USB 设备，需要管理员权限；非提权执行会失败并给出手动命令，不谎称成功。

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 返回 `index.html` |
| GET | `/api/ping` | `{"ok": true}` |
| GET | `/api/config` | 生效值 + 下拉候选 + `has_override` + 消息中台字段 + 鉴权状态，api_key 打码 |
| POST | `/api/config` | 校验白名单后把改动的键合并进覆盖文件（带备份），失败返回明确错误 |
| GET | `/api/relay-config` | relay 当前生效值 + `has_file` |
| POST | `/api/relay-config` | 校验白名单后写回 `tools/relay-config.json` |
| GET | `/api/backups` | 最近 5 个覆盖文件备份（文件名+时间） |
| POST | `/api/restore` | 把指定备份写回当前配置（写前先备份当前文件） |
| POST | `/api/restart` | 调 `moji-restart.ps1` 重启中台；失败返回手动命令 |
| POST | `/api/restart-relay` | 调 `moji-stop.ps1` + `moji-start.ps1` 重启 relay；失败返回手动命令 |
| POST | `/api/usb-reset` | 调 `usb_hub_reset.ps1` 复位 USB 链路（需管理员）；失败返回脚本输出与手动命令 |

## 不做的事

- 不部署官方 manager-web/manager-api。
- 不改固件（板子发唤醒词那一步是后续步骤，见 `IMPLEMENTATION_NOTES.md`）。
- 不启动真实中台、不连真 LLM/TTS（面板本身只读写配置文件）。

## 后续想法（v1 没做）

- 健康状态实时显示：唤醒回复标签里显示当前健康状态（healthy / network_down / llm_down / tts_down）。需要便宜的读取方式（例如中台把健康状态写进一个 JSON 文件、或面板调一个轻量接口）；v1 没接，见 `IMPLEMENTATION_NOTES.md`。
- 逐项“测试”按钮：官方 Go 版控制台有 VAD/ASR/LLM/TTS 可用性测试。v1 不做。
