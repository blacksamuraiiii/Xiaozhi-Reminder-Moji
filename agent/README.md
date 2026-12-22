# agent/ — 各助手接入件编写规范

这里每个子目录对应一个宿主 agent（Hermes / DSH / WorkBuddy / Deva），职责只有一个：
把宿主的工作事件变成对本地中台的一次 HTTP 推送。它们不碰串口、不碰 WebSocket、不排队、
不改宿主行为；中台（`xiaozhi-esp32-moji-server` 的 `notify_hub`）负责串行、断链与重试。

```
agent/
  hermes/      hook-notify.sh（Hermes hook）
  DSH/         宿主插件（index.js）
  WorkBuddy/   宿主插件（notify.mjs / install.mjs）
  Deva/        常驻 watcher + 语音桥（notify.mjs / watcher.mjs / voice-bridge.mjs / install.mjs）
```

四路的固定话术音频不在这里生成：统一由 `tools/gen-notify-audio.py` 一次合成 12 条（4 agent × 3 条动作）。

## 1. 接口契约

推送目标固定为 `POST http://127.0.0.1:8003/api/notify`，头 `X-Notify-Key: <server.auth_key>`。

| 字段 | 必填 | 取值 |
|---|---|---|
| `text` | 是 | 1–500 字，**必须与中台缓存话术逐字一致**才会命中缓存 |
| `emotion` | 否 | 28 个合法表情名之一，默认 `neutral` |
| `kind` | 否 | `speak`（默认）/ `silent`（只出脸+显示，不发声） |
| `source` | 否 | 固定小写名，只进日志：`hermes-hook` / `dsh` / `workbuddy` / `deva` |
| `device_id` | 否 | 只有一台在线时可省 |
| `close_after` | 否 | 默认 `true`（说完断链）；提问类可传 `false` |

事件到板子的映射（四路一致，脸与话术都是定案，不要各写各的）：

| 事件 | emotion | text |
|---|---|---|
| 需要人工授权 | `silly` | `<Name> 需要你授权` |
| 需要用户做选择 | `shocked` | `<Name> 需要你做出选择` |
| 一轮任务完成 | `excited` | `<Name> 任务已完成` |

`<Name>` 用宿主自己的短名：`Hermes` / `DSH` / `WorkBuddy` / `Deva`。子代理、cron、gadget 会话与
取消/失败的一轮一律不推。

## 2. 密钥

- 运行时从 `xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml` 的
  `server.auth_key` 读取；路径可被环境变量/配置覆盖。
- 密钥、设备 MAC、内网地址一律不得写进脚本、README、缓存文件或提交历史。
- 读不到 key 时留一行 stderr / 调试日志，然后照常退出，不做任何重试。

## 3. 缓存音频（固定话术）

文件放中台 `config/assets/<name>_notify_{approval,clarify,done}.wav`，并在
`core/handle/notifyHandle.py` 的 `FIXED_NOTIFY_AUDIO` 里加三条映射。

生成规则（唯一实现 `tools/gen-notify-audio.py`，四路共用；面板重生成也调它，改动前先看它）：

- EdgeTTS 声线 `zh-CN-XiaoxiaoNeural`（与中台 `config.yaml` 的 `EdgeTTS.voice` 一致）；
- 24 kHz、单声道、`pcm_s16le`；
- 编码由中台 `audio_to_data()` 按**连接采样率**处理，Opus 参数与实时 TTS 一致（24 kbps、
  complexity 10、SIGNAL_VOICE）；不要另起编码器或写死 16k，否则缓存话术会发颤/走音。
- **首部 500 ms 静音**：板子从 idle 进 speaking 的前 200 ms 解码/功放不稳，连接后的第一条
  提醒首字会被拖出颤音；500 ms 实测干净（200 ms 不够）。
- **尾部 200 ms 静音**：防止最后一个字被 `tts stop` 截断。
- 文本与映射逐字一致；wav 属本地缓存（`*.wav` gitignored），换机/重克隆后重跑生成脚本。
- 生成脚本用脚本自身位置推导仓库根，不写死用户路径。

## 4. 失败与日志

- 推送超时 2 秒；中台不在线、密钥缺失、板子离线都只写调试日志（默认关闭），
  **绝不阻塞宿主、绝不改宿主退出码、stdout 保持干净**。
- 同一动作的重复事件（如 WorkBuddy 的 Notification + PermissionRequest）在插件侧 8 秒内去重。
- 调试开关：`HERMES_*` / `DSH_*` / `WB_NOTIFY_DEBUG=1` / `DEVA_NOTIFY_DEBUG=1`，日志默认写 tmp。

## 5. 新接入一个助手

1. 建 `agent/<Name>/`，放 `README.md`（安装与验证）、事件入口脚本。
2. 三句文本按 §1 固定为 `<Name> 需要你授权 / 需要你做出选择 / 任务已完成`。
3. 在 `tools/gen-notify-audio.py` 的 `AGENTS` 里加一行（分隔符照 hook 文本），跑它生成三份 24 kHz + 前后静音缓存。
4. 在 `notifyHandle.py` 的 `FIXED_NOTIFY_AUDIO` 加三条映射。
5. 语法自检：`bash -n`、`node --check`、JSON 解析；grep 一遍确认无密钥/内网 IP/MAC。
6. 真机验收：连发两条提醒（第二条复用连接）、**连接后第一条首字不颤**、插话打不断、
   `/api/sessions` 的 `pending` / `failed` 归零。

接入方式按宿主能力分两档：Hermes / DSH / WorkBuddy 有 hook / 插件挂载点，事件入口跑在宿主
进程里；Deva 没有（主进程无 hook 通道、无插件格式），退而求其次——常驻 watcher 轮询它的
会话落盘（`~/.deva/data/chats/sess_*.json`）判定同样的三事件（见 `agent/Deva/README.md`
「为什么是轮询会话落盘」）。话术、表情、密钥解析、fire-and-forget 与去重的口径四路一致。