# Xiaozhi-Reminder-Moji

桌面提醒屏：一块 [movecall-moji-esp32s3](https://oshwhub.com/movecall/moji-xiaozhi-ai-derivative-editi)（1.28" 圆屏 ESP32-S3）跑小智语音助手，Hermes / DSH / WorkBuddy / Deva 的审批 / 提问 / 任务完成 / 定时提醒实时推上板子——出一张表情脸，说一句话。

## 架构

```
板子 (USB Serial/JTAG, SLIP 帧)
   │  麦克风 16k opus ↑   TTS 音频 ↓   [dev] 日志穿插（与帧写共用一把锁）
relay (Windows pythonw, tools/usb_relay.py)
   │  WebSocket, 断链自动踢醒残链板子（14 s 全链自愈）
xiaozhi-server (WSL, int8 ONNX ASR + EdgeTTS + glm function_call)
   │
   ├── 对话：唤醒 → listening 脸 → thinking 脸 → 情绪脸回复 → 回待机
   ├── HTTP POST /api/notify ← Hermes hooks（审批→silly / 提问→shocked / 完成→excited）
   │                          ← DSH 插件（agent/DSH）
   │                          ← WorkBuddy hooks（agent/WorkBuddy）
   │                          ← Deva 常驻 watcher（agent/Deva，轮询会话落盘）
   ├── 语音呼名：板子说「问一下 X …」→ voice_agents 分发
   │    （Hermes 子进程；DSH / WorkBuddy / Deva 长轮询 /api/voice-task/next → /reply）
   └── cron 提醒任务（prompt 内嵌 curl，到点播报）
```

28 张表情脸全量在用：唤醒 happy、聆听 listening、思考 thinking、回复按 emoji 情绪、闲置 20 s 一换、2 分钟眯眼、3 分钟入睡。

## 仓库引用（不内嵌）

| 组件 | 仓库 | 分支 |
|---|---|---|
| 固件（xiaozhi-esp32 fork） | [xiaozhi-esp32-moji](https://github.com/blacksamuraiiii/xiaozhi-esp32-moji) | `feat/usb-serial` |
| 服务端（xiaozhi-esp32-server fork） | [xiaozhi-esp32-moji-server](https://github.com/blacksamuraiiii/xiaozhi-esp32-moji-server) | `main` |

两个 fork 以 git submodule 锚定在本仓库；USB relay（`tools/usb_relay.py`）已收编进本仓库，源自 [hermes-gadget](https://github.com/blacksamuraiiii/hermes-gadget-movecall-moji) 项目并带上残链踢醒补丁。Windows 侧跑它的 Python 需要 `pyserial` + `websockets>=14`，版本见 `tools/requirements-relay.txt`（一个干净的 conda/venv 环境即可）。

## 快速开始

1. **取全三份代码**：`git clone --recursive https://github.com/blacksamuraiiii/Xiaozhi-Reminder-Moji.git`
   （子模块钉的是提交；要跟进 fork 分支最新提交，跑 `git submodule update --remote --merge` 或
   `git -C xiaozhi-esp32-moji pull` 后再提交新的 gitlink。）
2. **烧录固件**（WSL 编、Windows Edge Web Serial 烧）：
   ```bash
   export IDF_PYTHON_ENV_PATH=$HOME/.espressif/python_env/idf6.1_py3.11_env
   . ~/esp/esp-idf/export.sh
   cd xiaozhi-esp32-moji
   python3 scripts/build.py movecall/moji-esp32s3 --name movecall-moji-esp32s3 --wake-word nihaoxiaozhi
   python3 ../tools/make_flash_site.py --build build --out ~/flash-site-moji
   # Edge 打开 http://localhost:8780/ → 选 COM 口 → Install（烧前停掉占用串口的进程）
   ```
3. **起服务端**（首次自动下载 int8 模型 ~239 MB）：
   ```powershell
   powershell -File tools\moji-start.ps1    # hub(WSL) + relay(Windows) 一键全起
   ```
   或直接双击 `tools\start.bat`（bat 是双击入口，ps1 是实现——双击 ps1 默认只会打开记事本）。
   服务端密钥与 LLM key 写在其 `main/xiaozhi-server/data/.config.yaml`（本地文件，不入库）。
4. **接提醒**：Hermes → `~/.hermes/scripts/hook-notify.sh` 三个分支推 `/api/notify`；定时提醒 =
   一次性 cron 任务、prompt 内嵌 curl。
   DSH 侧装 `agent/DSH/`（Host 插件，审批 / 提问 / 完成三事件推同一接口）。
   WorkBuddy 侧一行接线：`node agent\WorkBuddy\install.mjs`（写 `~/.workbuddy/settings.json` 的
   hooks，`--project` 可只装当前项目，`--uninstall` 摘除）；语音呼名加 `--with-voice`（常驻桥 +
   登录自启，另需在 WorkBuddy「插件 → 添加插件」指向 `agent\WorkBuddy`），详见 `agent/WorkBuddy/README.md`。
   Deva 侧一行接线：`node agent\Deva\install.mjs`（常驻 watcher + 语音桥双自启；提醒即装即用，
   语音呼名需先在 Deva 设置「Deva 手机版」配对一次：`node agent\Deva\voice-bridge.mjs --pair "<链接>"`），
   详见 `agent/Deva/README.md`。
   四路共用的接口、事件映射、缓存音频与安全规约见 `agent/README.md`（新增助手照此写）。
5. **日常**：`start.bat` / `stop.bat` / `restart.bat` 双击起停；`server-enable.bat` / `server-disable.bat`
   管登录自启（Startup 文件夹零提权，装好后每次开机自动拉链）。对 Hermes 说「N 分钟后提醒我 X」即建提醒。

## 小智配置中台

`tools/admin/` 是单页配置面板（Python 标准库 + PyYAML，无前端框架、无数据库、不引 CDN），只绑本机：

```bash
~/.venvs/xiaozhi-server/bin/python tools/admin/admin.py
```

打开 http://127.0.0.1:8004/ 。五个标签：USB 连接（relay 参数 + 重连 USB / USB 链路复位）、消息中台（队列策略 + 通知拼接音频 + 鉴权状态）、模型与工具、提示词、唤醒回复与唤醒词、备份。

- 只写自己的两个文件：服务端 `data/.config.admin.yaml`（`load_config()` 深合并）与 `tools/relay-config.json`（relay 启动参数），不直接改主配置，PyYAML 重写不丢注释。
- 保存是全局的、只提交改动过的键；保存后按提示重启中台/relay，或点「保存并重启」。
- 通知音频是整句缓存（3 条动作 × n 个 agent），名字与动作一起合成，没有拼接停顿；面板只列三个动作（授权 / 询问 / 完成），每行可自定义播报文字，保存后自动重新生成 12 条音频。
- 详细说明见 `tools/admin/README.md`。

## 硬件

- movecall moji esp32s3（ES8311 codec + 240×240 圆屏 + USB 供电，纯 USB 无 UART 引出）
- 音频：上行 16 k opus 直通（`CONFIG_USE_AUDIO_PROCESSOR=n`），下行 TTS 设备端重采样

## 版本

- **v0.3.0（2026-12-22，正式版）**：第四路接入 Deva（`agent/Deva/` v0.3.0）——Deva 无 hook/插件挂载点，用常驻 watcher 轮询 `~/.deva/data/chats/sess_*.json` 判定审批/提问/完成三事件（增量消息位点、纯文本收尾才算完成、会话压缩位点回退、语音会话跨进程静默）；语音呼名「问一下 Deva 现在几点」经中台 `voice_agents.deva`（queue / `source=deva`）→ `voice-bridge.mjs` 长轮询 → Deva 内置「手机版」远程通道（X25519+HKDF+ChaCha20-Poly1305，`node:crypto` 零依赖）开独立会话取回最终答案 → 中台只播答案一声；`install.mjs` 装 watcher + 语音桥双自启。中台侧补 Deva 三条固定话术映射与 `FIXED_NOTIFY_AGENTS` 行、三份 `deva_notify_*.wav` 入库；呼名 ASR 别名 `deva / diva / david / dave / dva / 德va / 迪瓦 / 迪娃 / 蒂瓦 / 德瓦 / 戴瓦 / 达瓦 / 达娃 / 德尔瓦 / 德尔娃 / 德娃 / 得瓦 / 黛瓦 / 黛娃 / 代瓦`（实跑补「达瓦」「德尔瓦」两种 ASR 误识）。真机验证：提醒 done / question / approval 三事件全部命中本地缓存音频；语音呼名两次回传 ok=True、只播答案一声、无提醒抢播；`DEVA_VOICE_ENABLED=0` 配置级关闭通过。遗留：语音任务内 `ask_user` 的 fail-fast 分支真机未触发（mock 19/19 覆盖）、一次约 55 秒超时未复现未定位（`DEVA_NOTIFY_DEBUG=1` 抓 `%TEMP%\deva-voice.log`）。**评审整改（12-22）**：上述 55 秒超时定位为预算非硬上限（handshake/new/send 等待未按剩余预算钳制、归档在回传前），已改硬上限并把归档挪到回传后；另修静默解除等待对齐 watcher 轮询（≥2 倍）、listing 型 user 消息不再把未答审批卡判成已答、中台重试睡眠条目纳入去重、`last_id` 加 30 秒时效超时回 404、`notes/` 死链与 Deva 接线文案、hermes 静默口径收窄（`source=tool` + 首条 user 消息含 VOICE_HINT 才静默；`--source` 只认 gateway 内置来源）。真机未复测。
- **v0.2.0-pre（2026-12-09，测试版）**：小智配置中台（5 标签：USB 连接 / 消息中台 / 模型与工具 / 提示词、唤醒回复与唤醒词 / 备份；含 CSRF 防护、备份防同秒覆盖、重启失败给手动命令）；通知音频改为整句缓存（3 动作 × n agent，整句合成无拼接停顿，面板只列 3 条动作、可展开改路径）；面板可改队列策略、唤醒回复预设、固定话术路径；天气插件修复公共 GeoAPI 路径（`/v2`）；USB 页新增重连 relay 与 USB 链路复位两个按钮。

## 致谢

- 上游固件 [78/xiaozhi-esp32](https://github.com/78/xiaozhi-esp32)（MIT）
- 上游服务端 [xinnan-tech/xiaozhi-esp32-server](https://github.com/xinnan-tech/xiaozhi-esp32-server)
- relay 与 hook 架构经验来自 [hermes-gadget](https://github.com/blacksamuraiiii/hermes-gadget-movecall-moji) 项目