# Xiaozhi-Reminder-Moji

桌面提醒屏：一块 [movecall-moji-esp32s3](https://oshwhub.com/movecall/moji-xiaozhi-ai-derivative-editi)（1.28" 圆屏 ESP32-S3）跑小智语音助手，Hermes / DSH / WorkBuddy 的审批 / 提问 / 任务完成 / 定时提醒实时推上板子——出一张表情脸，说一句话。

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
   └── cron 提醒任务（prompt 内嵌 curl，到点播报）
```

28 张表情脸全量在用：唤醒 happy、聆听 listening、思考 thinking、回复按 emoji 情绪、闲置 20 s 一换、2 分钟眯眼、3 分钟入睡。

## 仓库引用（不内嵌）

| 组件 | 仓库 | 分支 |
|---|---|---|
| 固件（xiaozhi-esp32 fork） | [xiaozhi-esp32-moji](https://github.com/blacksamuraiiii/xiaozhi-esp32-moji) | `feat/usb-serial` |
| 服务端（xiaozhi-esp32-server fork） | [xiaozhi-esp32-moji-server](https://github.com/blacksamuraiiii/xiaozhi-esp32-moji-server) | `feat/notify-hub` |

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
   一次性 cron 任务、prompt 内嵌 curl（模板见 `notes/xiaozhi-reminder-plan-20261203.md` §14）。
   DSH 侧装 `agent/DSH/`（Host 插件，审批 / 提问 / 完成三事件推同一接口）。
   WorkBuddy 侧一行接线：`node agent\WorkBuddy\install.mjs`（写 `~/.workbuddy/settings.json` 的
   hooks，`--project` 可只装当前项目，`--uninstall` 摘除），详见 `agent/WorkBuddy/README.md`。
   三路共用的接口、事件映射、缓存音频与安全规约见 `agent/README.md`（新增助手照此写）。
5. **日常**：`start.bat` / `stop.bat` / `restart.bat` 双击起停；`server-enable.bat` / `server-disable.bat`
   管登录自启（Startup 文件夹零提权，装好后每次开机自动拉链）。对 Hermes 说「N 分钟后提醒我 X」即建提醒。

## 硬件

- movecall moji esp32s3（ES8311 codec + 240×240 圆屏 + USB 供电，纯 USB 无 UART 引出）
- 音频：上行 16 k opus 直通（`CONFIG_USE_AUDIO_PROCESSOR=n`），下行 TTS 设备端重采样

## 版本

- **v0.1.2（2026-12-08）**：唤醒即回「我在」（本地内嵌，断网可用）；TTS 播放期间统一 speaking 脸、说完回到本轮情绪；connecting 改为黄圈 + 与 neutral 同眼型，28 张表情帧率统一 100 ms；提醒改为实时优先（排队 TTL 2 分钟、离线重试 2×5 秒、忙时最多等 60 秒）。

## 致谢

- 上游固件 [78/xiaozhi-esp32](https://github.com/78/xiaozhi-esp32)（MIT）
- 上游服务端 [xinnan-tech/xiaozhi-esp32-server](https://github.com/xinnan-tech/xiaozhi-esp32-server)
- relay 与 hook 架构经验来自 [hermes-gadget](https://github.com/blacksamuraiiii/hermes-gadget-movecall-moji) 项目
