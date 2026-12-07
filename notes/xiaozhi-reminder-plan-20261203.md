# 小智提醒工具：改动清单

- 项目名：**Xiaozhi-Reminder-Moji**（原名 xiaozhi-movecall-moji，2026-12-07 伞形仓库发布时定名）
- 日期：2026-12-03（2026-12-04 更新：项目名 + 28 张脸已定版并推送）
- 状态：研究完成，只读核实，未动手。两个 fork 的头与上游一致。2026-12-03 第二轮研究：找了 21 个参考项目（§9），压力测试修正了 F1/F3/F4/S2/S3 的多处结论（名字表 28 个、F4 实例化点、S3 四条状态规矩、鉴权复用 `server.auth_key`），开发计划见 §10。2026-12-03 晚：28 张脸全部定版并推上 `blacksamuraiiii/hermes-gadget-movecall-moji` 的 `feat/emoji-xiaozhi-28` 分支（头 `828f81b`），P0.4 与 P4.4 已完成。
- 目标（用户 2026-12-03 定）：固件基于小智魔改，保留 28 张 emoji 脸；默认语音唤醒和对话走小智（复用 Whisper + TTS，不搭新语音栈）；中台跑在本地电脑，USB 连板子（WiFi 后期）；Hermes hook 和 DSH hook 发消息到中台，中台推给板子（出脸 + 说话）。

## 0. 核实过的起点

| 仓库 | 头 | 与上游关系 |
|---|---|---|
| `blacksamuraiiii/xiaozhi-esp32-moji` | `71add18` | 与 `78/xiaozhi-esp32` 一致 |
| `blacksamuraiiii/xiaozhi-esp32-moji-server` | `40959930` | 与 `xinnan-tech/xiaozhi-esp32-server` 一致 |
| 参考：`blacksamuraiiii/hermes-gadget-movecall-moji` | main `aeea2a5`（moji-emoji-v2.1） | 20 张脸的渲染器与 relay 在此 |

板子 `movecall-moji-esp32s3` 在小智固件里已是官方支持（`main/boards/movecall/moji-esp32s3/`），配置与实测硬件一致：GC9A01 240×240、ES8311、I2S 引脚 MCLK 6 / WS 12 / BCLK 14 / DIN 13 / DOUT 11、PA GPIO 9、BOOT GPIO 0、LED GPIO 21、背光 GPIO 3、SPI 40 MHz（`config.h`）。音频 24 kHz。IDF 要求 ≥ 6.0.1（`main/idf_component.yml`）。

### 已有的好消息（不用从零写）

1. **固件已有 `notify` 消息**：`main/application.cc:618` `OnIncomingJson`，`notify` 分支在 `:625`，`{"type":"notify","audio_url":...,"subtitles":[{"start_ms":0,"text":"..."}]}` → `StartNotification()`（`:1207`）。但它**不设表情**，且**只在 Idle 时接，忙时直接丢**（`:1208-1210`）。
2. **固件已有 `alert` 消息**：`application.cc:732`，`{"type":"alert","status":...,"message":...,"emotion":...}` → `Alert()`（`:790`）：设状态 + `SetEmotion()` + 显示文字 + 震动音。**不发声**，无声提醒零固件改动可用。
3. **固件已有 `llm` 表情消息**：`application.cc:709`，`{"type":"llm","emotion":"..."}` → `display->SetEmotion()`。服务端发什么脸，板子出什么脸。
4. **表情是数据驱动的**：`LcdDisplay::SetEmotion()`（`main/display/lcd_display.cc:1197`）先查主题的 `EmojiCollection`（GIF 走 `LvglGif` 逐帧回调，`:1250-1258`），查不到才回退到 Noto Emoji 字形。`EmojiCollection` 由 `main/assets.cc:338-375` 从 assets 分区索引的 `emoji_collection` 数组（`[{name, file}]`）建成；索引由 `scripts/build_default_assets.py:277` `process_emoji_collection()`（扫一个目录）+ `:335` `generate_index_json()` 生成。moji 板的默认集是 `noto-color-emoji_64`（`main/CMakeLists.txt:703-706`）。
5. **assets 分区 8 MB**：`partitions/v2/16m.csv`，`assets, data, spiffs, 0x800000, 8M`。28 张脸 GIF 约 1.2 MB，放得下。
6. **服务端 TTS 现成**：默认 `EdgeTTS`（`main/xiaozhi-server/config.yaml:249`），`TTSProviderBase.text_to_speak(text, output_file)`（`core/providers/tts/base.py:262`）；EdgeTTS 输出 MP3（`core/providers/tts/edge.py:21,39-61`）。
7. **服务端已有 HTTP 面**：`SimpleHttpServer`（`core/http_server.py:10`，`start()` 在 `:35`），路由在 `:48–75`，已有 `/xiaozhi/ota/`、`/xiaozhi/ota/download/{filename}`、`/mcp/vision/explain` 三组；WS 默认 8000 端口。注意 WS 路径 `/xiaozhi/v1/` **服务端并不强制校验**（`websocket_server.py` 里没有 path 检查）——relay 的 `--path` 只是个摆设，真正起作用的是 `device-id`。
8. **唤醒词默认就是你好小智**：`scripts/build.py:1653`，中文默认 `nihaoxiaozhi`，模型 `wn9_nihaoxiaozhi_tts`（`:334-338`）；ESP32-S3 走 AFE 唤醒（`:26`）。Kconfig 里 `WAKE_WORD_TYPE` 默认是 DISABLED，靠 `build.py` 自动选（`main/Kconfig.projbuild:990`）。

### 已核实的缺口（这就是改动清单的由来）

- 服务端**从不发 `{"type":"notify"}`**：`core/` 里搜 `notify` 只有 `sendAudioHandle.py:295` 的“停止 TTS 提示音”配置。`notify` 是固件等消息、服务端没人发的断头路。
- 服务端**没有设备登记表**：`WebSocketServer`（`core/websocket_server.py:42`）每次连接新建一个 `ConnectionHandler`，没有 `device_id → handler` 的表；想定向推给某一块板子，必须先加登记表。`ConnectionHandler.device_id` 已有（`core/connection.py:106,221`，取自 `device-id` 头或 `?device-id=` 查询参数）。
- `NotifyPlayer` 要的音频是 **OGG**：`main/notify/notify_player.cc:12` 用 `ogg_demuxer.h`，`:187` `Accept: audio/ogg`。EdgeTTS 给的是 MP3，**必须转码**（服务端已有 ffmpeg，`app.py` 里 `check_ffmpeg_installed`）。
- **USB 模式下 `notify` 的 `audio_url` 走不通**：`NotifyPlayer` 是板子自己用 HTTP GET 去拉音频（`notify_player.cc:184-189`），USB 模式板子没有 IP，自然拉不到。见 §5 的关键结论。
- 固件**没有串口/USB 传输**：`main/protocols/` 只有 `websocket_protocol` 和 `mqtt_protocol`；moji 板继承 `WifiBoard`（`main/boards/common/wifi_board.h:9`）。USB 直连要新写一个传输。
- 小毛病：moji 板的 `CustomLcdDisplay`（`movecall_moji_esp32s3.cc`，覆写 `SetupUI()` 做圆屏状态栏内边距）定义了但没用——`InitializeGc9a01Display()` 里 `display_ = new SpiLcdDisplay(...)`，覆写是死代码。以后加自定义显示类时记得真正实例化它。

## 1. 最终形态

```
板子（小智固件魔改，20 张脸）
  │ USB SLIP（先期） / WiFi WS（后期）
  ▼
usb_relay.py（USB→WS 桥，只转发，不懂业务）
  │ WS ws://127.0.0.1:8000/xiaozhi/v1/?device-id=...
  ▼
中台 = 改过的 xiaozhi-server（本地电脑，python app.py）
  │ ① 平时：小智对话（Whisper + LLM + EdgeTTS）
  │ ② hook 来了：POST /api/notify → 推给板子
  ▲
Hermes hook ─┘  DSH hook ─┘  （只发 HTTP，不管板子）
```

## 2. 固件任务（`xiaozhi-esp32-moji`）

### F1. 脸：用 GIF 集移植 28 张脸（推荐，不画矢量）
- 做法：把已有的 28 张 GIF（`~/workspace/xiaodou-emoji/collection-28/`，240×240，20 帧 × 100 ms；2026-12-03 晚已全部定版，`feat/emoji-xiaozhi-28` 分支的 `assets/emoji-xiaozhi/` 上有全套）做成一个 emoji collection 目录；在 `main/CMakeLists.txt:703–707` 把 moji 板的 `DEFAULT_EMOJI_COLLECTION` 从 `noto-color-emoji_64` 改成新集（该行在 `:707`）；`scripts/build_default_assets.py:277,335` 已有扫目录 → 写索引的逻辑，调用点在 `:919–923`（`:853` 只是 `get_emoji_collection_path()` 的定义），不用新写打包。注意 `assets.cc:347`：索引里带 `"eaf"` 字段的条目会被 GIF 路径跳过（那是 emote-pack 的）。
- 名字必须对齐：GIF 文件名（去掉扩展名）就是 `SetEmotion()` 查的名字；服务端发什么名字，见 S3/S4 的名字表。**名字表（28 个，已按服务端 `EMOJI_MAP` 校正）**：服务端 `core/utils/textUtils.py:8–29` 的 `EMOJI_MAP` 有 21 个固定名，LLM 回复里的 emoji 字符会经 `get_emotion()`（`:84–109`）转成 `{"type":"llm","emotion":名字}` 发下来，缺了名字板子就静默落回 Noto 字形（`lcd_display.cc:1213–1243`）。所以 20 张之外要补齐 `EMOJI_MAP` 的 9 个：funny、crying、surprised、relaxed、**sleepy**、confused、delicious、kissy、confident（其中 `sleepy` 是固件原生名，`LvglDisplay::SetPowerSaveMode` 用，计划原先写的 `sleeping` 是错的；9 个已于 2026-12-03 晚全部补齐定版）。最终表：neutral/happy/sad/thinking/**sleepy**/listening/speaking/silly/laughing/loving/angry/shocked/embarrassed/winking/excited/bored/cool/hi/connecting/disconnected + funny/crying/surprised/relaxed/confused/delicious/kissy/confident（28 个）。9 个新增名的字形回退覆盖率要等第一次构建/真机测 `SetEmotion` 返回值才知道。
- 验收：`SetEmotion()` 每个名字都返回 true，GIF 在转；`llm` 消息换脸即时生效。
- 参考：StackChan-CustomFW 是唯一核实过的自定义脸 fork（见 §9）：同样改 `DEFAULT_EMOJI_COLLECTION` 切到 `otto-gif` 集，21 张 GIF，`make_eyes.py` 用 Pillow 程序化生成 GIF——如果咱们的 20 张要重生成/改色，可以抄这个做法。
- 备选 F1b（用户 2026-12-03 定：不做）：把 `emoji_face.cpp` 的矢量画法（`FacePen`：line/arc/disc/fill_ellipse/half_ellipse/triangle，240 设计帧）移植成 LVGL canvas 逐帧画。好处是说话波形能跟真麦克风走、动画参数可调；代价是重写整个渲染器。说话脸按用户定的走 GIF 固定循环，参考用户之前发过的 bin 固件（`~/workspace/user/files/For_MOJI_20250318.bin`，小智原版 5 张 GIF 的做法），不跟麦克风音量走。

### F2. 通知要出脸：`notify` 加 `emotion` 字段
- 位置：`main/application.cc:625-656` 的 `notify` 分支 + `StartNotification()`（`:1207`）。
- 改动：`notify` JSON 接受可选 `"emotion"`；`StartNotification()` 里调 `display->SetEmotion(emotion)`；播完在 `StopNotification()`（`:1253`）或 `HandleNotificationFinished()`（`:1264`，原先写 1265 是错的）里把脸恢复成 `neutral`（现在 `StopNotification` 只清文字，不复位表情；`DismissAlert()`（`:802`）是复位的榜样）。
- 依赖：F1（名字表）。只影响 `notify`，不碰对话。

### F3. 通知别在忙时丢：改成队列（用户 2026-12-03 定：排队，不要单槽位）
- 位置：`main/application.cc:1207` `StartNotification`，丢弃守卫在 `:1208–1210`（`if (GetDeviceState() != kDeviceStateIdle || notify_player_.IsBusy()) { log; return; }`，`return` 在 `:1210`）。
- 改动：队列放在 `Application` 里（它拥有 `notify_player_`、`notification_playback_id_`，`application.h:147–148`，和状态机）。一个小 struct（`{audio_url, subtitles, emotion, enqueued_at}`）装进 `std::deque`——直接抄同一文件里已有的 `main_tasks_`（`application.h:136`，`std::deque<std::function<void()>>`）+ `Schedule()`（`application.cc:1273–1279`）的容器/线程形态。**深度 8**（条目只存 URL 字符串 + 字幕，不缓存音频，深度是体验问题不是内存问题）。**溢出：丢最旧的 + `ESP_LOGW`，并合并完全相同的重复项**（同 text+emotion）。**出队点：`HandleStateChangedEvent` 的 Idle 分支**——所有回 Idle 的路都经过 `SetDeviceState` → 状态变更事件；但必须在该分支的 `SetEmotion("neutral")` + `ClearChatMessages` 之后再出队，否则刚出队的脸/文字会被 wipe。忙守卫的两半都要保留：`state != Idle` **或** `notify_player_.IsBusy()` 都进队。耐久规则（抄 stackchan-fusion）：**只 ACK/播完才删，超时不删**——排队的提醒必须熬过一场长对话，不能过期丢。
- 待定（动手时定）：用户中途打断通知（BOOT/唤醒，`application.cc:947–952` 会 abort 通知开对话）后回到 Idle，要不要立刻播下一条——还是只在“通知/对话正常播完”回 Idle 时才出队。
- 依赖：F2。

### F4. USB 传输：新写一个串口协议（最大的固件活，全计划最大风险）
- 现状：固件只有 WiFi + WS。`Protocol` 接口在 `main/protocols/protocol.h:43`：`Start()`、`OpenAudioChannel()`、`CloseAudioChannel(send_goodbye=true)`、`IsAudioChannelOpened()`、`SendAudio()`、`SendText()`（protected），外加 `ProcessPending()`（默认空实现）、`SendWakeWordDetected` / `SendStartListening` / `SendStopListening` / `SendAbortSpeaking` / `SendMcpMessage`，以及 7 个 `On*` 回调。默认服务端采样率 24000，帧 60 ms。
- **实例化点已定位（原先写“没追到”是错的）**：`Application::InitializeProtocol()`，`main/application.cc:572–585`。选择是 **OTA 配置驱动，不是 Kconfig**：`HasMqttConfig()` → `MqttProtocol`，否则 `HasWebsocketConfig()` → `WebsocketProtocol`，否则警告 + **默认 `MqttProtocol`**（`ota.h:31–32`；`ota.cc:213–252` 从 OTA JSON 的 `"mqtt"` / `"websocket"` 段解析）。所以原计划“用 Kconfig 选传输”插不进去：要么加第三个 OTA 段（如 `"serial"` + `HasSerialConfig()` 分支），要么在 OTA 分支之前先查 Kconfig——注意一块从没收到过 OTA 配置的纯 USB 板子，按现有逻辑会默认走到 MQTT。`InitializeProtocol` 里所有的 `On*` 接线对任何 `Protocol` 实现都是现成的。
- 改动：新增 `main/protocols/serial_protocol.{h,cc}`，实现 `Protocol`：USB CDC 上跑 SLIP 帧（帧格式复用 relay 的：`0xC0` 定界，`0x01` 文本 JSON、`0x02` 二进制 Opus，见 `~/workspace/hgmoji-v2-work/tools/usb_relay.py:38-44`）；`SendText` 发 JSON，`SendAudio` 发 Opus 帧，收到的帧分发给 `on_incoming_json_` / `on_incoming_audio_`；启动时先发一个 `T_HELLO`（带 `device-id` 和 `path`，relay 靠它才拨号，见 R4）。hello/重连抄 `mqtt_protocol` 的现成形态：`reconnect_timer_`（`:60`）、`awaiting_hello_` / `hello_valid_`（`:76–77`）、`ParseServerHello`（`:83`，`:481–510`）、`GetHelloMessage`（`:89`，`:461–480`）、10 秒等 hello（`:317–329`，和 WS 的 `websocket_protocol.cc:188–204` 一样是 10 秒）；音频帧抄 WS 的带内 Opus 帧，不抄 MQTT 的 UDP 音频路。
- **动手前必须先定**：USB console 归属——固件里没有任何 USB serial 代码（`usb_serial_jtag` 只出现在 otto-robot 的充电检测和 esp-mosaico 的底层 LL 代码里；moji 的 `config.json` 的 `sdkconfig_append` 是空的，`sdkconfig.defaults` 里也没有 console 设置）。如果 ESP_LOG 的 console 也是 USB Serial/JTAG，日志输出会和 SLIP 帧抢同一个口。先看 `sdkconfig`/启动日志确认，F4 要用 IDF 自带的 `usb_serial_jtag` 驱动（不用加组件）或新加 TinyUSB CDC（`main/idf_component.yml` 里现在没有 tinyusb 依赖）。
- **没有先例**：全网没找到任何人在小智协议上跑 USB serial / SLIP / CDC，也没有任何 fork 实现过串口 `Protocol`。上游 README 里的 "USB RNDIS" 是反方向——`main/boards/common/rndis_board.{cc,h}` 用 `iot_usbh_rndis`，是 ESP32 当 USB **host** 从手机/上网卡取上行，不是把板子当网卡给电脑用，不能用来传 PC↔板子的数据。备选（只评估、不推荐）：TinyUSB RNDIS/ECM device 模式能让现成的 `WebsocketProtocol` + `notify` 的 `audio_url` 在 USB 上原样工作，但没有任何小智板子这么做过，还要 Windows 驱动 + PC 侧 IP 路由；只有 SLIP 走不通时再评估。
- 依赖：无（可与 F1–F3 并行）。验收：USB 线连上，`hello` 握手过（10 秒超时逻辑在串口版里同样要有），能唤醒、能对话。

### F5. 唤醒词：用“你好小智”（用户 2026-12-03 定，跟 Hermes-gadget 项目区别开来）
- 现状：默认 `nihaoxiaozhi` / `wn9_nihaoxiaozhi_tts`，零工作量。
- “你好小墨”不做：要走 `USE_CUSTOM_WAKE_WORD`（`main/Kconfig.projbuild:1015-1041`，默认词是 `xiao tu dou`），需要 ESP-SR MultiNet 自定义模型——模型从哪来、怎么转，本次没核实；用户已定不用小墨唤醒，自定义唤醒词这项关闭。

### F6. 无声提醒：`alert` 已能用，不用改
- 服务端直接发 `{"type":"alert","status":...,"message":...,"emotion":...}`，板子出脸 + 显示文字 + 震动音，不发声。适合“不用说话、看一眼就行”的提醒。固件零改动，只需服务端发（S4）。

## 3. 服务端/中台任务（`xiaozhi-esp32-moji-server`）

### S1. 设备登记表（定向推送的前提）
- 位置：`main/xiaozhi-server/core/websocket_server.py:42` `WebSocketServer`。
- 改动：加 `self.connections: dict[str, ConnectionHandler]`；`_handle_connection()`（`:85`）认证通过后按 `handler.device_id` 登记，连接断开时注销；加一个 `get_connection(device_id)` 供 S3/S4 查。
- 依赖：无。最先做。

### S2. 通知接口 `POST /api/notify`
- 位置：`main/xiaozhi-server/core/http_server.py:35` `SimpleHttpServer.start()`，照着 OTA/Vision 的样子加路由（新文件 `core/api/notify_handler.py`，仿 `core/api/ota_handler.py` / `vision_handler.py`）。
- 入参：`{device_id, text, emotion, kind}`（`kind`: `speak` 说出来 / `silent` 只显示；`emotion` 是 F1 的 20 个名字之一，非法名字直接 400 拒绝，不要静默落到 neutral）。
- 安全：HTTP 服务默认绑 `0.0.0.0:8003`，这个口子不能裸奔。**用现成的 `server.auth_key` 当共享密钥**（如 `X-Notify-Key: <auth_key>`，每个 handler 里验或经 aiohttp 中间件验），不要再发明第三套鉴权——WS 那边已有 `AuthManager` 的 HMAC-SHA256（`core/websocket_server.py:63–70`，`auth_enable` 默认 `False`，`allowed_devices`，`core/auth.py`，默认 30 天过期），HTTP 的 Vision 接口已有 Bearer `AuthToken`（`core/api/vision_handler.py:30–45`，JWT HS256 外层 + AES-256-GCM 内层，**1 小时过期**，`core/utils/auth.py:13`）。Vision 的 Bearer 模式不适合 hook（token 1 小时就过期）。**必须把 `auth_key` 写死在 `data/.config.yaml` 里**：`config_loader.py:78` 默认它是 `""`，`app.py:50–62` 按 `auth_key` > `manager-api.secret` > **每次启动随机 `uuid4`** 的顺序填充——不写死的话每次重启密钥都变，hook 的静态凭证就断了。注意 `allowed_devices` 白名单只在 `auth_enable` 为真时才进 `_handle_auth` 才生效，且在智控台模式下 `config_loader.py:78–82` 重建 server 字典时会丢掉它（只剩 `enabled`）。
- 依赖：S1。

### S3. 说话通知的发送器（USB 阶段的主力）
- **关键结论：USB 阶段不要走 `notify` 的 `audio_url`，走 `llm` + `tts` 流。** 原因：`NotifyPlayer` 是板子自己 HTTP 拉音频（`notify_player.cc:184-189`），USB 模式板子没 IP，拉不到。`llm` + `tts` 走的是 WS 本身，relay 原样转发二进制帧，USB 下能用。
- 做法（新模块，如 `core/handle/notifyHandle.py`，或挂在 `ConnectionHandler` 上的方法）：收到 S2 的请求后，对目标 `handler` 依次发两条 WS 消息——先 `{"type":"llm","emotion":"<脸>"}`（固件 `application.cc:709` 换脸），再按正常 TTS 流程发 `{"type":"tts","state":"sentence_start","text":...}` + Opus 音频帧 + `{"type":"tts","state":"stop"}`。TTS 音频复用现有发送管线：`core/handle/sendAudioHandle.py` 的 `sendAudioMessage()` / `send_tts_message()`，Opus 编码走 `TTSProviderBase.audio_to_opus_data_stream()`（`core/providers/tts/base.py:271`）。消息顺序两边都行：CustomFW 是 `tts:start` 在前、`llm/emotion` 在后，但代码证明 Speaking 状态不重置表情，只有 Idle/Listening/Connecting 才重置（`application.cc:1054–1067` vs `:1085–1093`），所以计划的 llm 在前也可以；上游自己的 `startPlayback` 也是 llm 在前。保持计划顺序。
- **S3 必须守的四条服务端状态规矩（核实发现，原先没写）**：
  1. **`sentence_id` 是 turn 的身份**：`sendAudioMessage` 会静默丢掉 `sentence_id != conn.sentence_id` 的音频（`sendAudioHandle.py:21–22`），TTS 工作线程也一样（`base.py:372–380`），每轮对话都会 mint 一个新 uuid（`core/connection.py:1059–1079`）。独立通知必须 mint 一个新的 id 并赋给 `conn.sentence_id`——而这会**冲掉正在进行的对话的 id**，导致那轮剩下的音频被当成过期丢掉。**通知中途发会静默杀掉正在进行的对话**：S3 必须和对话循环串行——只在空闲时发通知，或在 hub 侧排队等对话结束。
  2. **`send_tts_message("stop")` 是有状态的**（`sendAudioHandle.py:282–315`）：可选的停音提示、等音频播完、如果中途 sentence id 变了就直接返回不发 stop、停掉速率控制器、`clearSpeakStatus()`。还有 `if not conn.calling and sentenceType == LAST` 才发 stop（`:47–52`）——`conn.calling`（`connection.py:199`）会压住它，`close_after_chat`（`:180`，在 `:1731` 设置）会在通知后**直接断开连接**。S3 发 stop 前必须查这两项。
  3. **脸会在 TTS 结束时自动复位**：默认 `listening_mode_ = kListeningModeAutoStop`（`application.h:142`），`tts` 的 `stop` 之后板子回 **Listening，不是 Idle**。进 Listening 时 `HandleStateChangedEvent` 会把表情设回 `"neutral"`（`application.cc:1067`），进 Idle 也一样（`:1052–1062`，还会清聊天消息）。所以通知的脸只在说话期间活着——这是设计使然，不是 bug；说完板子停在 Listening 还是 Idle，要真机看。
  4. **说话期间麦克风还在听**：S3 的流程从不发 `stt`，所以服务端 `client_is_speaking` 一直是 `False`（只有 `send_stt_message` 才把它设 `True`，`sendAudioHandle.py:346`）。服务端 `receiveAudioHandle.py:29,89` 在 `client_is_speaking` 为 false 时会把麦克风音频送 VAD/ASR，语音触发会调 `handleAbortMessage` / 中途开一轮对话。S3 应该在通知 TTS 期间把 `client_is_speaking` 设 `True`（或等效手段），否则用户在通知说话时插一句话可能把通知打断。
  - 补充：WS 和 HTTP 共用一个 asyncio loop（`app.py` 里 `ws_task` + `ota_task` 都是 `asyncio.create_task`），aiohttp handler 里可以直接 `await sendAudioMessage(...)`，但对话进行中它会和 TTS 工作线程抢（见第 1 条）。
- 依赖：S1、S2。F1（脸名字）。

### S4. 无声提醒的发送器（顺手做）
- 做法：同一登记表，对目标 handler 发 `{"type":"alert","status":...,"message":...,"emotion":...}`。不用 TTS。固件零改动（F6）。
- 依赖：S1、S2。F1（脸名字）。

### S5. WiFi 阶段才做的 `notify`（`audio_url`）发送器
- 做法：`text_to_speak(text, tmpfile)`（EdgeTTS 出 MP3，`core/providers/tts/edge.py:45-61`）→ ffmpeg 转 OGG/Opus（服务端已有 ffmpeg，`core/utils/util.py` 有封装）→ 存到可访问目录 → 在 `SimpleHttpServer` 上加静态路由（如 `/notify/audio/{name}`）→ 发 `{"type":"notify","audio_url":"http://<本机IP>:8003/notify/audio/<name>.ogg","subtitles":[{"start_ms":0,"text":...}],"emotion":"..."}`。`emotion` 字段要 F2 先加上。
- 依赖：S1、S2、F2，以及板子切到 WiFi。USB 阶段不做。

### S6. 本地运行核对
- 入口：`main/xiaozhi-server/app.py`，同时起 WS（8000）和 HTTP（8003）；配置 `main/xiaozhi-server/config.yaml`（`server.ip/port/http_port`，`selected_module` 默认 VAD SileroVAD / ASR FunASR / LLM ChatGLMLLM / TTS EdgeTTS，`config.yaml:239-249`）。
- 核对项：Python 依赖装好、ffmpeg 在、EdgeTTS 能联网（断网时说话通知失败要有明确报错，不要静默丢）、`device-id` 与板子一致。

## 4. Relay 任务（`tools/usb_relay.py`，已收编进本仓库）

现状：SLIP 帧 `0xC0` 定界，`T_TEXT=0x01` JSON、`T_BINARY=0x02` 音频（`:38-44`）；`serial_reader`（`:380`）→ `on_frame`（`:408`）把帧原样发到 WS；`ws_reader`（`:435`）把 WS 消息写回串口；`connect_ws`（`:340`）等板子的 `T_HELLO` 才拨号，75 秒重试。**没有控制页**（评审核实原版与收编版都没有 `GET /status`、`POST /switch`，本节此前写错了）。

- **R1. 改目标**：`--target ws://127.0.0.1:8000`，`--path /xiaozhi/v1/`（`connect_ws` 里 `url = target + path`，`path` 取自 hello 或 `--path` 参数）。
- **R2. 带 `device-id`**：服务端认 `device-id` 头或 `?device-id=` 查询参数（`websocket_server.py:85-118`）。relay 的 `connect_ws` 不传额外头，最简单是 URL 后拼 `?device-id=<id>`；id 从板子的 `T_HELLO` 里取（F4 的 hello 里带上），或加 `--device-id` 参数。
- **R3. 去掉 subprotocol**：relay 默认带 `hermes-gadget.v1` 子协议（`connect_ws`），xiaozhi-server 不用子协议——加个开关，目标是 xiaozhi 时不传。
- **R4. `T_HELLO` 握手**：relay 等板子先发 `T_HELLO` 才拨号。F4 的串口协议启动时必须发 `T_HELLO`（含 `device-id`、`path`），否则 relay 永远不拨号。
- **R5. 二进制帧不用改**：Opus 音频帧走 `T_BINARY` 原样转发，`MAX_FRAME = 16 KB` 对 Opus 帧绰绰有余；真机验收时确认即可。
- **R6. 目标默认值**：`--target` 默认改为 `ws://127.0.0.1:8000`（手动跑 relay 不再拨 Hermes 的 8765）；没有控制页可改——原计划要求改的 `UI_PRESETS_DEFAULT` 在代码里不存在。

## 5. Hook 客户端（仓库外，各写一个小件）

- **Hermes hook**：Hermes 那边有提醒/审批/办完事件时，调 `POST /api/notify`（S2），带 `device_id` + `text` + `emotion`。脸映射沿用 DSH-emoji 设计：授权→`silly`、提问→`shocked`、办完→`excited`（`notes/设计-DSH-emoji提醒.md`）。
- **DSH hook 插件**：同上，DSH 里对应事件调同一个接口。DSH 插件只做 HTTP 客户端，不监听端口（`notes/设计-通用桌面宠物-多后端.md` §十二已定）。
- 这两个都不在本次两个 fork 里，单独立项；接口契约就是 S2。

## 6. 顺序与依赖

```
S1 登记表 ──┬── S2 /api/notify ──┬── S3 说话通知（llm+tts）──┐
            │                    └── S4 无声提醒（alert）      │
F1 脸 GIF 集 ─┴──（名字表对齐）────────────────────────────┼── 真机验收 1：USB 下提醒出脸+说话
F2 notify 加 emotion（WiFi 阶段用）                          │
F3 忙时排队（队列，深度 8）                                     │
F4 串口协议 ── R1–R6 relay 改目标 ──────────────────────────┤
F5 唤醒词（先用你好小智）                                    │
F6 alert 零改动（已可用）                                    │
S5 notify audio_url 发送器（WiFi 阶段）                       └── 真机验收 2：WiFi 下 notify 路
S6 本地运行核对（贯穿）
```

建议的第一刀（最小闭环）：F1 + F4 + R1–R4 + S1–S4。跑通“USB 连着，Hermes hook 一来，板子出傻脸并把话说出来”，再做 F2/F3/S5 和 WiFi。

## 7. 还不知道、要真机验的（2026-12-03 第二轮研究后更新）

已解决的（从本节划掉，结论留在这里备查）：
- ~~F4 的实例化点~~ → 已定位：`Application::InitializeProtocol()`，`application.cc:572–585`；选择是 OTA 配置驱动（`HasMqttConfig()` → MQTT，否则 `HasWebsocketConfig()` → WS，否则默认 MQTT），不是 Kconfig。见 F4。
- ~~说话波形取舍~~ → 用户 2026-12-03 定：GIF 固定循环，参考 bin 固件，F1b 不做。
- ~~自定义唤醒词“你好小墨”~~ → 用户 2026-12-03 定：不用小墨唤醒，这项关闭。
- ~~GIF 解码开销~~ → 已算清：每张 GIF 解码约 281 KB（`gifdec.c`，5×w×h），同一时间只活一张（`gif_controller_` 是 `unique_ptr`），GIF 字节留在 flash mmap 里不占 RAM；LVGL 堆是 PSRAM-backed（`CONFIG_LV_MEM_SIZE_KILOBYTES=1024` 基础池 + 8 MB PSRAM 时再加 2.5 MB 池 + 2 MB 图片缓存）。20 张 × 20 帧 × 100 ms 没问题。
- ~~`tts` 通知说完后的脸~~ → 已确认：脸**一定**会在进 Listening 时复位成 neutral（`application.cc:1067`），不是“可能”。剩下的只是说完停在 Listening 还是 Idle（默认 `kListeningModeAutoStop` → Listening），真机看一眼。xz-go 的 `auto_listen` 标志是个现成答案：把“说完要不要继续听”做成注入调用的参数，而不是写死。

仍未知、要真机/构建时验的：
1. **moji 板的 PSRAM 到底多大（R8 还是 R2）**：仓库里只写了 `target: esp32s3`，没有芯片型号。运行时代码会自适应，大概率两种都能跑，但 2 MB PSRAM 的板子会比较紧。从启动日志的 `esp_psram_get_size()` 或芯片丝印确认。
2. **9 个新增脸名的字形回退**：`funny/crying/surprised/relaxed/sleepy/confused/delicious/kissy/confident` 如果没有对应的 GIF，`SetEmotion` 会落到 Noto 字形再落到 Material 符号，最后返回 `false` 悄悄保持上一张脸。`noto_emoji_get_utf8` 的定义在托管组件里，新 clone 里没有——第一次 `idf.py build` 下载组件后、或真机测 `SetEmotion` 返回值时才能确认。
3. **USB console 归属**：ESP_LOG 的 console 是 UART 还是 USB Serial/JTAG？如果是后者，日志输出会和 SLIP 帧抢同一个口。看 `sdkconfig`/启动日志。见 F4。
4. **通知中途打断的语义**：用户在通知说话时唤醒/按 BOOT（`application.cc:947–952` 会 abort 通知开对话），回到 Idle 后要不要立刻播队列下一条——还是只在“正常播完”回 Idle 时才出队。见 F3。
5. **服务端在 Windows 下跑**：中台跑在用户本地电脑（Windows），`xiaozhi-server` 的依赖（Python、ffmpeg、EdgeTTS 联网）在 Windows 下要实测一遍；`config.yaml` 里的路径、端口（8000/8003）与本机已有服务别撞。
6. **`notify` 的字幕时间**：`subtitles` 的 `start_ms` 现在只能按整句给一个（`{"start_ms":0,"text":全文}`）。xz-go 的 `EstimateSubtitles(text, speed)` 是现成答案：按文本+语速估算时间轴，不用实测 TTS 时长。WiFi 阶段（S5）再做。
7. **EmoteDisplay 那条线**：小智另有一套 `emote` 引擎（`espressif2022/esp_emote_expression ^1.0.2` + `otto-emoji-gif-component ^1.4.0`，`main/display/emote_display.{h,cc}`），8 块板子在用，跑自己的 30 fps 双缓冲渲染任务，脸名必须存在于 `.eaf` 资产包里。moji 板现在走的是 `LcdDisplay` + `EmojiCollection`，不是它；20 张自定义脸走 emote 要用 Espressif 的工具另外做 `.eaf` 包，比直接丢 GIF 文件麻烦。以后上游如果收敛到 emote 引擎，F1 的 GIF 集可能要换地方挂——v1 不管，记一笔。

## 8. 需要用户定的事（已定，2026-12-03 20:23）

- **唤醒词**：用“你好小智”，跟 Hermes-gadget 项目区别开来。“你好小墨”不做（自定义模型单独立项也不开了）。（见 F5）
- **说话脸**：GIF 固定循环，参考用户之前发过的 bin 固件（`~/workspace/user/files/For_MOJI_20250318.bin`，小智原版 5 张 GIF 的做法）。不上矢量版、不跟真音量走。（见 F1/F1b）
- **忙时提醒**：排队，不要 F3 的单槽位最新者胜。F3 改成队列实现。
- **`/api/notify` 的鉴权**：共享密钥头。WSL 下不一定是 127.0.0.1，不绑 IP。

## 9. 参考项目（2026-12-03 第二轮研究）

核实口径：A 组（小智生态）每项功能点都在 clone 的代码里读过；B 组（中台与 agent→设备）多为 README/文档级核实，未逐行读源码——表里标明。星数与最后提交日是 2026-12-03 查到的值。

### A. 小智生态（代码级核实）

| # | 项目 | ★ / 许可 / 最后提交 | 偷什么 | 别抄什么 | 映射 |
|---|---|---|---|---|---|
| A1 | [hackers365/xiaozhi-esp32-server-golang](https://github.com/hackers365/xiaozhi-esp32-server-golang) | 473 / MIT / 2026-11-24 | 唯一一个 S1+S2+S3+S5 端到端都做完了的：`GetChatManager(deviceID)` 注册表（`internal/app/server/app.go:451`）、`POST /admin/inject_msg`（`websocket_server.go:132`，body `{mode, device_id, message, audio_url, subtitles, skip_llm, auto_listen, voice, speed}`）、`HandleInjectMsg` 两种模式（`app.go:540`：`notify` 走 `NotifyService` 发 `{"type":"notify","audio_url","subtitles"}`；speak 走 `InjectMessage`，`skip_llm`/`auto_listen` 两个标志直接回答了 §7.2“说完回 Listening 还是 Idle”）、`NotifyService`（TTS→OGG/Opus 实时流、AES-256-GCM 加密过期 token 的音频 URL、Redis 15 分钟 TTL、没传字幕时 `EstimateSubtitles(text, speed)` 估算时间轴——回答了 §7.7） | `/admin/inject_msg` 本身**没鉴权**（附近的鉴权检查被注释掉了）；Go 实现，只能抄设计不能抄代码；`notify` 模式仍要板子自己 HTTP 拉音频，解决不了 USB 阶段 | S1、S2、S3、S5；§7.2、§7.7 |
| A2 | [rebelthor/Warble](https://github.com/rebelthor/Warble) | 37 / MIT / 2026-06-16 | 最干净最小的 S1+S2：`sessions sync.Map` + `FindByDeviceID`（`server/internal/ws/server.go`，device-id 取 `Device-Id` 头或 `?device-id=`，和上游行为一致）；`POST /debug/say {device_id?, text}`（`server/internal/debug/debug.go:58`），device_id 在只有一个会话时可省、多会话时必填——这条路由规则直接抄；`InjectText` 推到和真实音频同一个 channel，注入和对话轮次天然串行；`GET /debug/sessions` 列会话（S6 调试用） | 只开在 `WARBLE_DEBUG=1` 下，无鉴权；注入一定走 LLM（没有 skip-LLM 路、没有 emotion 参数）；注入会**抢占**当前轮次，和咱们 F3 的排队规则正好相反 | S1、S2、S3（形态）；F3 的反面教材 |
| A3 | [7H3-CH053N/StackChan-CustomFW](https://github.com/7H3-CH053N/StackChan-CustomFW)（+ [rudyll/stackchan-ai-server](https://github.com/rudyll/stackchan-ai-server)） | 31 / MIT（固件）· AGPL-3.0（服务端）/ 2026-10-22 | 唯一核实过的“自定义 GIF 脸 + 主动说话”都在一个项目里的：`DEFAULT_EMOJI_COLLECTION` 从 `noto-color-emoji_64` 切到 `otto-gif`（和 F1 同一个机制）、21 张 GIF、`make_eyes.py` 用 Pillow 程序化生成 GIF（咱们的 20 张要重生成/改色时抄这个做法）；`speakPCM()` 是 S3 的标准接线顺序（`tts:start` → `llm/emotion` → Opus 帧 → `tts:stop`）；`/vinci/say?occasion=…`（HA 事件 → Gemini 攒一句话 → TTS → 说出来）是最接近“hook 事件 → 说出来的提醒”的现成例子；`Board::OnEmotion()` 钩子（`llm` 分支里调，板子可跟动作） | 单设备（`anyActiveSession()` 随手挑一个会话，没有 device-id 寻址）；`/vinci/*` 无鉴权；`speakPCM` 开头 `drainFrameQueue()` 会丢掉排队的帧（和 F3 相反）；服务端是 AGPL-3.0 的 patch，别往咱们 MIT/Python 中台里抄代码；钉在老上游 commit `4632dc51`，patch 可能贴不上 `71add18` | F1、S2、S3 |
| A4 | [LucaZhang7784/stackchan-fusion](https://github.com/LucaZhang7784/stackchan-fusion) | 5 / **无 LICENSE** / 2026-11-14 | F3 最好的队列/健壮性范本：线程安全 FIFO `_enqueue_push`（`record_id` 去重）、单 worker（上一条播完 + 0.5 s 才推下一条）、离线时重排队不丢、pending 记录**只 ACK 后删、超时不删**、每条 push 带 `msg_uid` 去重（5 分钟）、ACK 超时 2 s / 重试 30 s、5 分钟静默 ping 探活、唤醒时用 `robot_pending` MCP 工具补读 | 无 LICENSE，只能学思路不能抄代码；µ-law/MQTT 旁路传输是错方向（要公开 EMQX、要改固件、绕开小智协议）；`robot_say` 会把话截成 ≤60 词摘要——提醒必须逐字说，不能摘要 | F3、S3（hub 侧队列）；S6（探活） |
| A5 | [joey-zhou/xiaozhi-esp32-server-java](https://github.com/joey-zhou/xiaozhi-esp32-server-java) | 1439 / MIT / 2026-12-03 | 注册表在代码里是真的（`SessionManager.java:45,48`：`sessions` + `deviceIdToSessionId` 两个 map）——第三个独立证实 | “服务端主动推送”只在 README 里，代码里没追到具体接口；Java + MySQL/Redis + Vue 全家桶，不适合咱们单用途 Python 中台 | S1（形态） |
| A6 | ChromBot（EVAL Engine） | 博客 only，无公开仓库 | 宣称在同款硬件（240×240、ES8311）上做了 GIF emoji 显示 + 按 MAC 绑设备——如果属实正好对上 F1/S1 | **无法核实**，不要当依据；“UART link”只有博客一句话 | 仅作线索 |
| A7 | [jwhna1/xiaozhi-esp32-jtai](https://github.com/jwhna1/xiaozhi-esp32-jtai) | 5 / MIT / 2026-04-04 | 无 | 停在上游 v2.2.2 的老 fork，没有 push/notify 相关工作 | — |
| A8 | **USB-serial：明确没有先例** | — | 全网没找到任何人在小智协议上跑 USB serial / SLIP / CDC，也没有任何 fork 实现过串口 `Protocol`。F4 + R1–R6 是新活。已排除的弯路：上游 "USB RNDIS" 是反方向（`rndis_board.{cc,h}` 用 `iot_usbh_rndis`，ESP32 当 USB host 从手机取上行，不能传 PC↔板子数据）；ESP USB Bridge 是换桥芯片的产品；ESPHome/Wyoming 只有 WiFi。唯一的参考就是咱们自己的 `usb_relay.py`。 | — | F4、R1–R6 |

A 组共识：上游缺的永远是同一两件——`device_id → 在线会话` 的表，和一个查表注入的 HTTP 接口。没有一家在 push 里带 `emotion`，没有一家做了和 F3 一样的忙时队列。

### B. 通知中台与 agent 事件 → 物理设备（README/文档级核实为主）

| # | 项目 | ★ / 许可 | 偷什么 | 别抄什么 | 映射 |
|---|---|---|---|---|---|
| B1 | [Blueforcer/awtrix3](https://github.com/Blueforcer/awtrix3)（已归档，后继 AWTRIX NG，PolyForm 非商业） | 2345 / 未注明（NG 是 PolyForm-NC 1.0.0） | 最好的通知队列语义：`stack: true` = 排队、`false` = 立刻替换当前通知（正是 F3 的“排队 vs 最新者胜”开关，咱们已定排队）；每条通知带 `seconds` 过期；`clients[]` 把一条通知转发给别的设备；通知（一闪而过）与常驻 app（占一个轮播位）是两类内容——正好对应咱们 `kind: speak`（打断+说话）与 `kind: silent`（显示） | 设备 API **无鉴权**（局域网信任），S2 别学这个；AWTRIX 3 已归档 | S2（payload 形状）、S3/S4、F3 |
| B2 | [jcdietrich/green-terminal](https://github.com/jcdietrich/green-terminal) | 3 / 无 LICENSE | 最接近的队列实现形态：NVS 持久化循环队列（重启不丢）、Normal / Alert / Sticky alert 三档、控制动词齐全（`add_message` / `add_alert` / `add_sticky_alert` / `skip` / `clear_queue` / `clear_alerts`）——S2/S3 可以照抄这套动词 | 循环队列会无限重播（README 自己都标了这个坑）——咱们的队列播完必须出队，不能循环；无 LICENSE，只能学思路 | F3、S4 |
| B3 | [vandalon/ultimatrix](https://github.com/vandalon/ultimatrix) | 15 / Other | 优先级语义：normal 等 10 秒、夜间模式下最多等 1 小时、不抢 urgent 的；high 立刻全亮度显示 30 秒、闪警告标志。空消息 = 解除 | MQTT 明文无鉴权；200 字上限是 LED 矩阵的限制，不是咱们的 | S2（priority 字段）、F3（两级优先级） |
| B4 | [gotify/server](https://github.com/gotify/server) | ~16250 / MIT | 最好的中台鉴权/token 模型：**一个发送方一个 token**（application token 只发，`POST /message?token=…`）+ **一个接收方一个 token**（client token 管 WS 流）。Hermes 和 DSH 各拿各的 token，吊销/限流可以按源头来——S2 的 v2 升级方向（v1 先用一个共享密钥，机制一样，只是查表） | 别把“存下所有历史”抄过来（咱们说完的队列必须有界、出队即删） | S1、S2（鉴权） |
| B5 | [binwiederhier/ntfy](https://github.com/binwiederhier/ntfy) | ~35800 / Apache-2.0 + GPLv2 | Bearer token（`tk_…`）鉴权；priority 1–5；`Delay` 头（延后投递，10 秒–3 天，以后可以做“30 分钟后提醒我”）；cache-duration 过期模型（排队的提醒过期了就别说了，别迟到） | topic 名就是密码、广播日志模型（所有订阅者收到所有消息）——不适合单设备寻址；别把它当依赖引进来 | S2、F3（过期） |
| B6 | [tronbyt/server](https://github.com/tronbyt/server) | 230 / Apache-2.0 | 设备注册表形态最接近 S1（加设备 → 设备 id → 按 id 推，`POST /v0/devices/<id>/push`，设备 WS 模式 + HTTP 轮询兜底）+ 每设备 API key（Bearer，存板子 NVS） | app 轮播模型（推一个 app 占一个轮播位）不适合打断式说话提醒；Go + DB 太重 | S1、S2 |
| B7 | [icefoxj/claude-monitor](https://github.com/icefoxj/claude-monitor) | 5 / CC-BY-4.0 | 离咱们的 relay+中台最近：hooks → 本地 daemon → USB 串口 → ESP32-S3，**只走 USB 不要 WiFi**；daemon 是串口唯一写者（“一个进程写串口，事件按序、有日志、按 session 跟踪”——正是 relay 该有的纪律）；紧急度排序 `error > waiting > question > paused > compacting > processing > idle`（waiting/question 应该跳过 FIFO 插队——F3 的优先级层）；30 秒心跳、60 秒无心跳显示“host lost”（板子上的连接中状态就该这么来） | 行协议无握手（一行一个命令，无 JSON）——咱们的 SLIP `T_HELLO` 握手更好；Windows only；CC-BY-4.0 许可证对代码复用不寻常 | S1、F3（优先级）、R1–R6 |
| B8 | [DanWahlin/agent-buddy](https://github.com/DanWahlin/agent-buddy) | 75 / MIT | **唯一明确支持 Hermes Agent 的角色显示项目**；六个 agent（Copilot、Claude Code、Codex、Grok Build、**Hermes Agent**、OpenClaw）；角色状态 Idle / Surprise / Working / Needs attention / Complete（Surprise ≈ 咱们的 `shocked`，Needs attention ≈ 授权/提问的 `silly`/`shocked`）；hooks → companion service（`127.0.0.1:4667`）→ 合成一个状态 → USB/WiFi 到设备 | 单状态合成会**丢消息**（和咱们的队列要求正好相反）；角色包有商标说明，别直接拿图 | F2、S1、S3/S4 |
| B9 | [sep/cc-status-plugin](https://github.com/sep/cc-status-plugin)（+ bridge + display） | 1 / MIT | 最干净的三跳架构：插件 hooks → 本地 TCP broker（NDJSON 事件流）→ bridge 跑状态机 → USB 串口一行 JSON 到固件；**一份正式的 wire-protocol 规范文档**就是契约（和咱们 R4 的 `T_HELLO`/SLIP 规范同一个角色）；`CLAUDE_STATUS_SLOT` 把 session 绑到槽位（≈ 咱们的 `device-id`） | 最新状态胜出，不排队——提醒不能学这个 | R1–R6、S1 |
| B10 | [yufeikang/indicator-ai-companion](https://github.com/yufeikang/indicator-ai-companion) | 1 / MIT | 两条设计原则直接抄：“bridge 只推**语义，不推帧**”（发一个语言无关的 `status`，颜色/动画由设备自己定）；“有未读的 needs-you 提示时屏保不启动”（紧急提醒永远不被藏起来） | 无队列（状态显示）；ESPHome/LVGL 栈和咱们的小智固件不是一路 | S1、S2、F2、S3/S4 |
| B11 | [wxtsky/CodeIsland](https://github.com/wxtsky/CodeIsland) | 2603 / MIT | 事件→脸映射最成熟的表：Idle → 睡觉 / Processing → 工作 / Wait Approval → 提醒 / Wait Question → 提问（和咱们的 授权→`silly`/提问→`shocked`/办完→`excited` 对得上）；“只在你不在时才往 ntfy 转发”是通知策略的先例（别在用户正看着的时候打扰） | BLE 传输（咱们 USB 优先更好）；macOS only | F2、S3/S4 |
| B12 | [rullerzhou-afk/clawd-on-desk](https://github.com/rullerzhou-afk/clawd-on-desk) | 6846 / **AGPL-3.0** | 12 态事件→动画词汇表最丰富（idle、thinking、typing、subagent、building、权限气泡 Allow/Deny、完成庆祝、睡觉、error） | **AGPL-3.0，别抄代码**；Electron 桌面应用、无硬件；角色图是 Anthropic 的资产 | F2（词汇参考） |
| B13 | [iwanant/dsh-emotion-ball](https://github.com/iwanant/dsh-emotion-ball) | 1 / MIT（代码；素材另有社区许可） | **唯一 DSH 原生的事件→情绪映射**，是咱们 DSH hook 的地面真相：`31 收到任务 → 30 思考 → 32 处理 → 40 取回 / 36 上网 → 33 完成（2 秒）→ 34 出错 / 35 等确认 / 41 停止 / 38 拒绝`；空闲慢转 `02 待机 / 03 好奇 / 04 发呆 / 19 满足`；完成/出错亮紫色 `!`、等提问亮 `?`，用户在 DSH 里点一下/滚一下/打字就算已读。插件 host 在 `127.0.0.1:8766` 提供 `/state` 等接口（和咱们 relay 的预设端口撞了，动手时注意） | Windows only + 138 MB Electron；素材是非商业许可；轮询 `/state`（咱们 hub 是 WS 主动推，更好） | DSH hook 设计、F2、S3/S4 |

B 组共识：**没有成熟项目把“agent 事件 → 说出来的提醒、忙时排队”做全了。** 所有 agent→设备项目都是静默状态显示（图标/颜色/脸，最多一声 beep），所有通知中台推的都是静默可视消息。咱们要的是组合，不是照搬。

### 跨项目通用模式（直接拿来用）

| 需求 | 共识做法 | 来源 |
|---|---|---|
| S1 设备注册表 | `device_id → handler` 字典，连接/认证时登记、断开时注销；每设备一个 API key 存在设备侧 | Tronbyt（B6）、AWTRIX NG `api_key`、claude-monitor 按 session 建表（B7）、indicator 按 session 建表（B10） |
| S2 `/api/notify` 鉴权 | 每个发送方一个 token，放 header（`Authorization: Bearer <token>` 或 `X-Api-Key`），吊销按源头；localhost 只当兜底，WSL 下不能当唯一防线 | Gotify（B4）、ntfy（B5）、Tronbyt（B6） |
| S2 payload | `{text, title?, priority, seconds?, emotion?, kind?}`；非法 `emotion` 直接 400，不要静默落到 neutral | AWTRIX 3（B1）、ultimatrix（B3） |
| F3 队列 | FIFO + 两级优先级（normal 排队/延后，high 打断）；每条消息带 `seconds`/过期；有界；播完出队（绝不循环重播）；skip/clear 动词；心跳让过期状态肉眼可见 | AWTRIX `stack`（B1）、green-terminal（B2）、ultimatrix（B3）、claude-monitor（B7） |
| 队列优先级（建议值，抄 B7） | `error > waiting/approval > question > processing > idle`；授权/提问类说话提醒插队，日常提醒不插队 | claude-monitor（B7） |
| 事件→脸 | 只发语义不发帧：一个语言无关的 `status`/`emotion` token，颜色/动画由设备定；“办完”这类瞬时脸闪 ~2 秒回 neutral | indicator（B10）、dsh-emotion-ball 33 完成 2 秒（B13）、CodeIsland（B11） |
| Relay（R1–R6） | daemon 是串口唯一写者；hook 只管 fire-and-forget 发 HTTP；bridge 跑状态机；wire 规范是正式文档；30 秒心跳；bridge 静默就自动 AFK/屏保 | ClaudePanel（B9）、claude-monitor（B7） |
| 去重/过期 | 没人做去重。过期只有两种：每条消息的 seconds（AWTRIX/ultimatrix）和缓存时长（ntfy）。咱们自己加：排队的提醒超过 N 分钟就过期丢掉，连续相同的提醒合并 | AWTRIX（B1）、ntfy（B5） |

## 10. 开发计划（2026-12-03 第二轮研究后定稿）

分工总原则：**用户在自己电脑上编译、烧录、真机测试、装 hook、跑中台；这边出代码、文档、核查。** 这边没有 ESP-IDF 工具链，**绝不宣称固件编译通过**；固件代码以“用户本机编译为准”，服务端 Python 代码这边可以语法检查 + pytest（纯函数部分），整机联调必须真机。

### Phase 0 — 立项与地基（先做，不写业务代码）

目标：两个 fork 就绪、本地能跑通服务端、所有待核实的点落地成文。

| # | 任务 | 仓库 + 位置 | 验收 |
|---|---|---|---|
| P0.1 | fork 已确认（已做）：`xiaozhi-esp32-moji`（`71add18`）、`xiaozhi-esp32-moji-server`（`40959930`） | — | 两头与上游一致（已核实） |
| P0.2 | 用户本机：两个 fork 各 clone 一份；服务端按 README 在 Windows 上跑一遍（`python app.py`，WS 8000 + HTTP 8003 都起来）；ffmpeg 在、EdgeTTS 能联网 | server fork | 服务端起来、能看到启动日志、无端口冲突 |
| P0.3 | 从启动日志确认两件事：moji 板 PSRAM 大小（R8 还是 R2，§7.1）、USB console 是 UART 还是 USB Serial/JTAG（§7.3） | firmware fork | 两个答案写进本清单 §7 |
| P0.4 | 脸名字表定稿 28 个（见 F1）：先按表出 GIF 文件，文件名 = 名字 | `~/workspace/xiaodou-emoji/collection-28/` | 28 个文件名和表一一对应（已完成，2026-12-03 晚逐张验收定版，全家福已重跑，全部推上 `feat/emoji-xiaozhi-28`） |
| P0.5 | 中台 `auth_key` 写死进 `data/.config.yaml`（见 S2）；`config.yaml` 里端口、模型选型确认一遍 | server fork | 重启两次密钥不变 |

### Phase 1 — 第一刀：最小闭环（F1 + F4 + R1–R4 + S1–S4）

目标：USB 线连着，hook 一来，板子出脸并把话说出来。**全计划最大风险在 F4（串口协议），它是第一刀里最先开工的活**——F4 滑了，后面什么都测不了。

| # | 任务 | 仓库 + 位置 | 验收（真机） |
|---|---|---|---|
| P1.1 | F4：`SerialProtocol` 实现 `Protocol`（`main/protocols/serial_protocol.{h,cc}`），OTA 加 `"serial"` 段或 Kconfig 前置判断（见 F4），hello/重连抄 `mqtt_protocol`，SLIP 帧复用 relay 格式 | firmware fork | USB 连上，hello 握手过（10 秒超时），能唤醒、能对话 |
| P1.2 | R1–R4：relay 改目标 `ws://127.0.0.1:8000` + path `/xiaozhi/v1/`、URL 拼 `?device-id=`、去掉子协议、等 `T_HELLO` 拨号 | hermes-gadget-movecall-moji `tools/usb_relay.py` | relay 日志看到拨号成功、帧双向走通 |
| P1.3 | F1：28 张脸 GIF 集（已全部定版，`~/workspace/xiaodou-emoji/collection-28/`，`feat/emoji-xiaozhi-28` 分支上有）+ `DEFAULT_EMOJI_COLLECTION` 切换 + 名字表对齐 | firmware fork | `SetEmotion()` 28 个名字全返回 true；`llm` 消息换脸即时生效 |
| P1.4 | S1：设备登记表 `device_id → handler` + `GET /api/sessions` 调试列表（抄 Warble 的 `/debug/sessions`） | server fork `core/websocket_server.py` | 连上板子后列表里能看到它；断开消失 |
| P1.5 | S2：`POST /api/notify`（`{device_id, text, emotion, kind}`，非法 emotion 400，`X-Notify-Key` 验 `server.auth_key`） | server fork `core/api/notify_handler.py`（新文件，仿 `ota_handler.py`） | curl 发一条，无 key 401、非法 emotion 400、合法 202 |
| P1.6 | S3：说话通知发送器（`llm` 换脸 + `tts` 流），守四条状态规矩（见 S3：空闲才发、mint 新 `sentence_id`、查 `calling`/`close_after_chat`、通知期间 `client_is_speaking=True`）；hub 侧单 worker FIFO（抄 fusion），并发 hook 不交错 | server fork `core/handle/notifyHandle.py`（新文件） | USB 下 hook 一来，板子出对应脸 + 把话说出来；说完脸回 neutral、状态回 Listening；对话进行中发通知不杀掉对话 |
| P1.7 | S4：无声提醒发送器（`alert`，固件零改动） | server fork | `kind: silent` 的 hook 只出脸 + 文字，不出声 |
| P1.8 | P1 联调验收（真机，用户做） | — | ① 板子 USB 连中台，唤醒说一句话正常对话；② curl 调 `/api/notify`，板子出傻脸并说话；③ 拔板 5 秒内中台不崩、不刷错误，插回自动重连；④ 中台重启后 `auth_key` 不变 |

### Phase 2 — 队列 + 两个 hook（F2、F3、hook 客户端）

目标：提醒不丢（排队）、Hermes 和 DSH 的事件真的能推过来。

| # | 任务 | 仓库 + 位置 | 验收（真机） |
|---|---|---|---|
| P2.1 | F3：固件通知队列（`Application` 里 `std::deque`，深度 8，溢出丢最旧 + log + 合并相同项，只 ACK/播完才删；Idle 分支出队，在 neutral 复位之后） | firmware fork `main/application.cc` | 对话中连发 3 条提醒，3 条按序全播出来，一条不丢；第 9 条进来时最旧的一条被丢且有日志 |
| P2.2 | F2：`notify` 加 `emotion` 字段 + 播完脸回 neutral（WiFi 阶段用，USB 阶段先备好） | firmware fork | `notify` 带 emotion 出脸，播完回 neutral |
| P2.3 | Hermes hook：提醒/审批/办完事件 → `POST /api/notify`，脸映射 授权→`silly`、提问→`shocked`、办完→`excited` | Hermes agent 侧（仓库外，用户装） | Hermes 里批一个审批，板子出傻脸并说话 |
| P2.4 | DSH hook 插件：同上，DSH 事件表以 dsh-emotion-ball 的状态机为准（§9 B13：收到任务→思考→处理→完成/出错/等确认/停止/拒绝）；插件只做 HTTP 客户端，不监听端口 | DSH 侧（仓库外，用户装） | DSH 里一个任务办完，板子出星星眼 2 秒 |
| P2.5 | 队列优先级：授权/提问类插队（`error > waiting/approval > question > processing > idle`，抄 B7），日常提醒 FIFO；排队超 N 分钟的过期丢掉（N 默认 30，抄 ntfy 的过期思路） | firmware fork + server fork | 排队里有一条日常提醒时，来一条授权提醒先播 |
| P2.6 | P2 联调验收（真机，用户做） | — | ① 忙时提醒排队不丢；② 两个 hook 各触发一次，脸都对；③ 队列满、过期、插队三条都测过 |

### Phase 3 — WiFi（传输切换 + `notify` 路）

目标：板子脱离 USB，走 WiFi 直连中台；`notify` 的 `audio_url` 路跑通。

| # | 任务 | 仓库 + 位置 | 验收（真机） |
|---|---|---|---|
| P3.1 | 传输切换：Kconfig/OTA 切回 `websocket`，板子 WiFi 直连 `ws://<中台IP>:8000/xiaozhi/v1/` | firmware fork | 拔掉 USB，板子 WiFi 连上中台，对话正常 |
| P3.2 | S5：`notify` 发送器（EdgeTTS 出 MP3 → ffmpeg 转 OGG/Opus → 静态路由 `/notify/audio/{name}` → 发 `{"type":"notify","audio_url","subtitles","emotion"}`）；音频 URL 用加密过期 token（抄 xz-go `NotifyService`，不要裸静态文件）；字幕用 `EstimateSubtitles` 估算（抄 xz-go） | server fork | WiFi 下 `notify` 路出脸 + 说话 + 字幕滚动 |
| P3.3 | relay 退役（USB 阶段结束）：控制页预设、文档更新 | hermes-gadget-movecall-moji | 文档写明 USB 阶段已结束，relay 留作调试工具 |
| P3.4 | P3 联调验收（真机，用户做） | — | WiFi 下提醒、对话、唤醒全过；断网重连后自动恢复 |

### Phase 4 — 收尾与加固

目标：能长期用的状态，不是 demo。

| # | 任务 | 仓库 + 位置 | 验收 |
|---|---|---|---|
| P4.1 | 鉴权升级：每源一个 token（Hermes 一个、DSH 一个，抄 Gotify 的 application token 模型），吊销按源头 | server fork | 吊销 DSH 的 token 后 Hermes 还能推 |
| P4.2 | 文档：`docs/` 里加中台说明（注册进文档索引）、CHANGELOG 一条、hook 接入说明（给以后加第三个 agent 用） | 两个 fork | 文档与实现一致 |
| P4.3 | 上游同步：两个 fork 各自和上游对一次（`78/xiaozhi-esp32`、`xinnan-tech/xiaozhi-esp32-server`），有用的小改挑进来 | 两个 fork | 同步记录写进 CHANGELOG |
| P4.4 | 9 张新增脸 GIF 补齐（funny/crying/surprised/relaxed/sleepy/confused/delicious/kissy/confident），`SetEmotion` 全表复测 | firmware fork | 28 个名字全返回 true（GIF 已全部补齐定版并推送；`SetEmotion` 全表复测等固件接入后真机做） |

### 依赖总图

```
P0 地基（PSRAM/Console/名字表/auth_key）
  │
  ├─ P1.1 F4 串口协议 ──┐
  ├─ P1.2 R1–R4 relay ──┼── P1 联调：USB 下提醒出脸+说话
  ├─ P1.3 F1 脸 ────────┤
  └─ P1.4–P1.7 S1–S4 ───┘
        │
        ├─ P2.1 F3 队列 ──┐
        ├─ P2.2 F2 ───────┼── P2 联调：排队 + 双 hook
        └─ P2.3–P2.4 hook ┘
              │
              ├─ P3.1 WiFi 切换 ──┐
              └─ P3.2 S5 ─────────┼── P3 联调：WiFi 下 notify 路
                    │
                    └── P4 收尾（鉴权升级/文档/上游同步/补脸）
```

### 本计划最大的风险（第二轮研究后定）

**F4，USB 串口协议。** 它是唯一从零写的子系统，卡在第一刀的关键路径上，而且计划对它的假设是最弱的：传输选择是 OTA 驱动且默认 MQTT（不是 Kconfig）、固件里零 USB serial 代码、没有 TinyUSB 依赖、console 归属未定——F4 一滑，后面什么都测不了。缓解：P0.3 先把 console 归属和 PSRAM 定了再动手；F4 先做最小版（hello + 文本 JSON 通了再接 Opus 音频）；如果 SLIP 实在走不通，再评估 TinyUSB RNDIS/ECM device 模式（见 F4），不要中途换方案。
第二风险是 **S3 的 `sentence_id` 冲掉进行中的对话**——静默失败，没有报错。缓解就是 S3 的第 1 条规矩：只在空闲时发通知，hub 侧单 worker FIFO 串行。

## 11. 2026-12-04 开工：口径变更与已落地

### 用户当天定的三条（覆盖 §8 的相关项）

1. **传输仍走 USB 优先**（F4 + relay 照做），WiFi 后置。§1 原方案不变。
2. **中台放 WSL**，Windows 侧用一个 node 端口转发（8000/8003 → WSL），不在 Windows 装 Python（本机实测：Windows 无 Python、无 ffmpeg、无 winget；WSL 有 Python 3.11 + uv + ffmpeg）。
3. **ASR/TTS 全用服务端现成的**（FunASR/SenseVoice + EdgeTTS），不接 whisper；唤醒词「你好小智」。**提醒出声只复用 TTS**。

### 与 `feat/dsh-gadget`（pet host 多后端）的关系

那条线作废：不再需要切后台，也不需要 pet host 自建语音栈与 brain 路由。Hermes 与 DSH 都只当 HTTP 客户端，打到中台 `POST /api/notify`。

### 今天已落地（代码在本工作副本，未推送）

- 两个 fork 已 clone 到本目录：`xiaozhi-esp32-moji`（`71add18`）、`xiaozhi-esp32-moji-server`（`40959930`）。
- **F4 串口协议**：新增 `main/protocols/serial_protocol.{h,cc}`（SLIP 帧与 relay 一致，T_HELLO 带 MAC 与 `/xiaozhi/v1/`，ping 回显，10 s/30 s 超时，USB-Serial-JTAG 驱动复用 console 已装实例）；`CONFIG_USE_SERIAL_PROTOCOL` 接入 `InitializeProtocol`，moji 板 `config.json` 打开；串口模式下 `WifiBoard` 不启 WiFi、跳过 OTA 版本检查（`ota.cc` 构造时补 `current_version_`）。
- **relay**：`connect_ws` 支持从 hello 取 `device-id` 拼查询参数、目标无子协议时不发 subprotocol、重复 hello 不重复建链；`--device-id` / `--sub` 参数；自检 `--selftest` 通过。
- **F1 脸**：28 张 GIF（1,173,568 B）落到 `main/assets/emoji/emoji-xiaozhi/`，`build_default_assets.py` 新增「项目内集合优先」查找（避免 `fullclean` 删掉 managed component 里的美术），moji 板 `DEFAULT_EMOJI_COLLECTION=emoji-xiaozhi`；离线校验 28 个名字与约定表逐一对应。
- **S1**：`core/device_registry.py`（`device_id → ConnectionHandler`，连接登记、断开注销、新连接顶替旧连接）。
- **S2**：`POST /api/notify`（`X-Notify-Key` 比对 `server.auth_key`；`kind=speak|silent`；非法表情 400；设备不在线 404；单设备可省 `device_id`）+ `GET /api/sessions`。
- **S3/S4**：`core/handle/notifyHandle.py`——单 worker FIFO、等空闲最长 120 s、mint 新 `sentence_id`、说话期间 `client_is_speaking=True`、无声提醒走 `alert`。

### 尚未验证（不下结论）

- 真机链路（板子↔relay↔中台）还没跑过：固件已编出可烧的镜像，等着在 Windows Edge 里烧。
- 语音对话还缺 LLM 的 API key（启动日志 `LLM 的 API key 未设置`）。

### 已验证（2026-12-04）

- **固件编译通过**（WSL，ESP-IDF v6.1.0）：`BUILD_EXIT=0`，`xiaozhi.bin` 2.4 MB（OTA 分区 4 MB）、
  `generated_assets.bin` 2.7 MB（assets 分区 8 MB）；解析 bin 的索引确认 28 条表情 + 28 个 GIF；
  `build/config/sdkconfig.h` 里 `CONFIG_USE_SERIAL_PROTOCOL 1`、`CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG 1`。
- 烧录站已生成并跑起来：`~/flash-site-moji`，`http://localhost:8780/`（Windows 侧 200），
  五段含 assets `0x800000`。详见 `notes/编译与烧录-20261204.md`。
- 中台在本机 WSL 实跑（`~/.venvs/xiaozhi-server`，CPU 版 torch，PyAV 提供 libopus），WS 8000 + HTTP 8003 都起。
- 假板子走真实协议：设备登记、`/api/sessions`、401/400/404 各档、`kind=silent` 出 alert、
  `kind=speak` 出 `llm` → 34 个 Opus 帧 → `tts stop`；忙时不出声、超时丢弃。
- relay 的真实 `connect_ws()` 打服务端：带 `?device-id=`、无子协议、重复 hello 复用连接。
- 三个分支已推送：`xiaozhi-esp32-moji@feat/usb-serial`、`xiaozhi-esp32-moji-server@feat/notify-hub`、
  `hermes-gadget-movecall-moji@feat/xiaozhi-relay`。
- 接口与联调步骤见 `notes/中台接口-20261204.md`。




## 12. 2026-12-07：P1.8 真机验收②⑦ + 修复两笔

§11 的「尚未验证」两条均已解决：真机链路 12-04 下午已跑通（relay-moji5.log 有完整对话，LLM key 已配），本次补完推送验收。

### 已验证（真机，2026-12-07）

- **P1.8②**：`POST /api/notify kind=speak` → 板子出声说话 8 秒回 listening（speak 路 = llm 换脸 + tts 流，USB 下走通）。
- **P1.7**：`kind=silent` → `Alert [...]` 无声路两次到板（shocked / cool）。
- **中台重启自动恢复**（P1.8 邻接项）：杀 hub → relay 转发 close → 板 5 s 重播 hello → relay 重拨 → 23 s 链路全恢复、设备重登记、alert 再达。
- **4 张 GIF 的改动定性**（12-04 未提交遗留）：angry/confused/surprised/thinking 旧图 dmax 120.2–132.8 超圆屏半径 120 会被裁角，新图收到 111.4–115.7；与圆屏修复一并提交（`762c709`）。

### 本次提交

| 仓库 | commit | 内容 |
|---|---|---|
| firmware `feat/usb-serial` | `762c709` | 12-04 遗留：藏 top_bar_/content_、SetChatMessage 置空、4 张 GIF 收进圆内（已随 12-04 镜像真机验证） |
| firmware `feat/usb-serial` | `1c9de56` | System time 未设警告一次化（原来 1 Hz 刷屏淹没 relay 日志；USB 模式无 SNTP 永不设时） |
| server `feat/notify-hub` | `0f76dde` | hub 日志修复：logger 是 loguru，printf 式 %s 参数不插值，11 处日志全空打印；转 f-string，重启后实测带值 |

### 待办

- P1.8③ 物理拔插（要人手）；`1c9de56` 的镜像编好后走 flash 站重刷（刷机前停 relay）。
- Phase 2 剩余：hook 客户端（Hermes/DSH）待事件口径拍板；P2.5 队列优先级/过期在 hook 事件词表定了一起做；F2/F3（notify 字段与设备侧队列）归 WiFi 阶段。

### 刷机验证（2026-12-07 09:13）

- `1c9de56` 已刷入真机（flash 站 8780 五段，09:13:26 板子重启）。时间告警实测 **0 条**（旧固件每秒一条），日志只剩 10 s 一条 SystemInfo 呼吸。
- 链路自动恢复：relay 09:13:34 接 COM5 → 09:13:37 WS 连上中台，11 秒全恢复；`Alert [excited]` 推送照达。
- P1.8③ 实质验证：刷机窗口板子缺席约 10 分钟，中台无报错不崩，回来即自动重连（严格版「拔线 5 秒内观察」可再补，机制相同）。
- 遗留排查经验：Edge 报 `Failed to open serial port` = COM 被占（当时 relay 两代进程占口，全杀即好）；Windows 侧进程查询要小心 `-like "*usb_relay*"` 会匹配到查询进程自身，造成「幽灵复活」假象。

## 13. 2026-12-07：语音链路排障（根因实锤 + 修复）

### 症状三期演变

1. 09:14 轮：VAD 触发但 ASR 全乱码（中韩英混杂，SenseVoice `language:auto` 下翻韩文）。
2. 09:41 轮：VAD 一次不触发，唤醒 3 秒后服务端发告别语断链（`no_voice_close_connect` 判定整场无语音）。
3. 用户侧感受：无聆听/思考表情（官方行为：进 Listening 表情回 neutral，非 bug）、说话无回复。

### 根因（证据链）

**设备侧 SLIP 帧与 ESP_LOG 控制台输出在 USB-Serial-JTAG 同一口上无互斥并发写**（编译笔记 §4「console 放 USB 方便联调」的决策代价）：

- 铁证 1：中台收到的 MCP tools/list JSON 里织进了日志字节（`descripItion`、`real-t10me 398in5format8ion`——"I (398505)" 之类的日志行数字字母混进了帧负载）。
- 铁证 2：relay 报 `unknown frame type 0x31 (177 B)`、日志行被拦腰截断（`[dev] e`）——帧边界被打散。
- 铁证 3：`WriteFrame` 在 `write_mutex_` 下分多次驱动写（1.5 KB 帧要多次 `usb_serial_jtag_write_bytes`），ESP_LOG 走 console 路径不持该锁——日志行落在两次块写之间即织入帧中。
- 推论：音频帧同样被搅碎 → 服务端解码出噪声 → VAD 不触发/触发后 ASR 吃噪声乱码 → 无语音判定 → 告别断链。三个症状一个病根。
- 排除项：`Server sample rate 16000 does not match` 警告是官方设计（两端协议本就 16k，设备自重采样播放）；服务端 opus 输入解码正确（硬编码 `Decoder(16000,1)`、960 样本）。

### 修复（`feat/usb-serial`）

1. **中台**：`FunASR.language: zh`（auto 会把中文短句翻成韩文，配置注释自带警告）；`delete_audio: false`（保留 ASR 实际吃的 `tmp/asr_*.wav` 取证）。
2. **固件**：`write_mutex_` 改 `static std::recursive_mutex`；装 `esp_log_set_vprintf(&LogVprintfHook)` 把所有 ESP_LOG 写 funnel 到同一把锁下（含 \n→\r\n 保持 relay 分行）；WriteFrame 锁类型同步。约 50 行。
3. 残余风险：panic backtrace 与极早期启动日志不走该 funnel（可接受——都发生在无帧流量时）。

### 判据（刷机后验收）

- relay 日志不再出现 `unknown frame type` / 截断行；
- 说话后 VAD 触发、`tmp/asr_*.wav` 是干净语音、ASR 文本正确响应；
- 唤醒后不再 3 秒告别断链（有语音帧即更新 last_activity_time）。

### 结案（2026-12-07 12:30）：语音乱码真凶 = ASR 模型空壳

**根因**：`models/SenseVoiceSmall` 只有 600 KB 配置外壳，`model.pt`（936 MB 权重）与 `am.mvn`（CMVN 归一化）从未下载成功。funasr 加载残缺模型后**对任何输入都稳定输出多语言幻觉乱码**——EdgeTTS 完美音质合成对照喂它照样乱码，实锤定罪。12-04 起所有「听不懂」皆此一因，板子全链路（采集→AFE/直通→opus→SLIP→relay→中台解码）自始清白。

**判别方法（以后沿用）**：怀疑音频链时，先用 EdgeTTS 合成一句已知文本喂同款模型——模型本身都翻码就别查音频链。

**修复**：从 modelscope 重下完整官方模型（~936 MB）装入 `models/SenseVoiceSmall`，重启中台。实测：板子真实上行音频转写「你好，小志。」；对话「帮我查询一下扬州今天的天气。」一字不差。

**复盘**：当天四个镜像版本里，SLIP 日志互串是真 bug（已修，`632c732`），值得修；AFE/直通切换（`775f53d`）是对着坏模型的排障弯路——但直通路已被真模型验证可用且架构上更简（同老项目），保留不回退。增益、采样率、字节序、交错等五个理论全被离线实验证伪，浪费的只有分析时间，没浪费刷机（都在一个镜像里）。

**遗留**：天气需和风 API key（服务端内置 `get_weather` 插件 + `Intent: function_call`）；`delete_audio: false` 保留观察数日后改回 true；Hermes hook（P2.3）为下一工作项。

## 14. 2026-12-07 下午：语音堪用后的体验补强

### 已落地并实测

- **天气**（12:33 实测真数据）：`Intent: function_call` + `get_weather` 插件，key/host 照抄老项目 hermes-gadget 的 QWeather 凭据（扬州）；glm-4-flash 走 function_call 调工具，答「扬州阴天 8℃ 体感 4℃」。
- **告别语**：`end_prompt.enable: false`，无语音静默断链，实测两分钟无煽情。
- **音色**：确认本就是 zh-CN-XiaoxiaoNeural（A/B 桌面对照），无需改。
- **thinking 脸**（server `5e3b5a3`）：`send_stt_message` 后追加 `llm emotion thinking`，LLM 生成期间挂思考脸，用户已验收；回复自带情绪脸接管说话期。

### 本批固件（待第 5 刷）

- 聆听脸：`HandleStateChangedEvent` 进 Listening 挂 `listening`（原 neutral）。
- 唤醒脸：过 Connecting 挂 `happy`（老项目「唤醒回 Happy」定案），欢迎语播放期间持续，聆听脸接管。
- 闲置轮换：idle 满 30 秒起每 15 秒轮换 relaxed/cool/funny/winking/bored/sleepy（插线使用，功耗不设约束——用户口径）。

### 消息提醒 P2.3 第一版（已通）

- 形态（用户拍板）：扩展现有 `hook-notify.sh`，三个分支各接 `notify_board()`（curl POST /api/notify，2s 超时静默失败），Windows 弹窗照旧。
- 事件范围（用户拍板）：审批/提问/办完三事件先通；cron 提醒后续批次。
- 办完触发语义：与现有弹窗一致（所有完成的主会话都推），吵不吵以真实体验定，不做时长过滤（payload 无时长字段）。
- 验收路径：本轮会话结束即触发真实验收（板子自报「电脑上的活干完啦」）；smoke 已 202 通过。

### 排队

- ONNX int8 ASR（用户定案：消息提醒之后做，常驻应用轻量化优先）。
- cron 提醒事件接进 hook。
- delete_audio 改回 true（观察数日后）。

### 13:57 补丁批：推送收尾 + 人设重写

- **推送后断链**（server `ff1c7f9`）：官方 `tts stop` 让设备停在 listening，麦克风敞开挂 120 秒——用户实测「没唤醒却进聆听态」即此。修法：`_speak` 置 `close_after_chat`，LAST 收尾 stop+close，设备断链自愈回 standby。日志实证：`idle → speaking → listening → idle` 全程 <3 秒。
- **固定话术缓存**（server `fe5bab6`）：三条品牌话术（Hermes 任务已完成/需要你授权/需要你做出选择）预生成 16k wav 于 `config/assets/hook_notify_*.wav`（缺了用 edge-tts 重新生成，同 xiaoxiao 音色），`notifyHandle` 直发缓存音频跳过 EdgeTTS——受理 11 ms、零外呼。wav 不入库（与 wakeup_words 同例）。
- **人设重写**（data/.config.yaml `prompt:`）：官方台湾腔机车人设 → 温和直接的「安静同事」风。纪律抄老项目 gadget SOUL（≤50 字、口语、不寒暄、不复述、不确定直说）；尾部单 emoji 走 EMOJI_MAP 驱动回复情绪脸（🙂办成 😆好笑 🤔拆解 🙄没听清 😲意外 😳办砸 😴晚安 😎搞定，情绪不明不带）。错误回复同步改「小智开小差了，稍后再试一次吧」。

### 遗留（按用户排期）

- ONNX int8 ASR 轻量化（消息提醒之后做——常驻应用轻量化优先）。
- cron 提醒事件接 hook。
- delete_audio 改回 true。

### 14:05 批：ONNX int8 + 单次会话

- **ASR 轻量化落地**：`selected_module.ASR: SherpaASR`（纯配置切换，零新代码——服务端本就内置 `sherpa_onnx_local` provider 与 sense_voice int8 通道）。实测：hub RSS **2.2 GB → 0.83 GB（-62%）**，模型 936 MB → 239 MB（modelscope 首启自动下载），单句推理 ~400 ms → **84-151 ms**；板子 wav 与合成对照转写质量与 fp32 持平。回退 = 配置改回 FunASR（fp32 权重留本地）。
- **单次会话模式**（server `802761b`，用户需求：TTS 完回空闲态换表情，不要连续对话）：`conn.chat` 置 `close_after_chat`，回复 LAST 收尾 stop+close，设备回 standby；下次交互重新唤醒。唤醒应答（不走 chat）与通知推送（自置同标志）不受影响。

### 今天（12-07）累计成果快照

语音全链（唤醒/ASR/TTS/表情三态/单次会话）、天气工具、消息提醒三事件（本地缓存音频秒推）、ONNX 轻量化，全部真机验收通过。

### 14:20 批：闲置时间轴照抄老项目 + cron 提醒定案

- **闲置表情时间轴**（firmware `503911a`）：自创的 30s 宽限+15s 轮换废弃，照抄老项目 app.cpp 常数：**20 秒一张静息脸 → 一轮跑完（120s）定 bored 眯眼 → 180 秒（3 分钟）定 sleepy 入睡长挂**，注释原话「she sleeps only after the pool has run once」。
- **cron 提醒路径定案（实测验证）**：
  - 实验事实：cron 会话 `task_id` 带 `cron:` 前缀、payload 无提醒内容；`on_session_end` 的完成播报对 cron 是噪音（实测板子喊了一嗓子）。
  - hook v0.7（`5785980`）：`task_id cron:*` 早退，后台任务不再播报完成。
  - **内容路径 = cron job 的 prompt 自带 curl 推送**：建提醒时（如「30分钟后提醒我吃药」）生成一次性任务，prompt 内嵌 `curl POST /api/notify`（提醒文本+表情+key），触发即推。实测：14:18:21 板子 cool 脸说「定时提醒测试：吃药时间到了」，cron 上下文 curl 无审批卡顿，任务跑完自清，完成播报零出现。
  - 模板：`hermes cron create "in <N>m" "你是定时提醒的执行器。立即用 terminal 工具执行…curl -sS --max-time 3 -X POST http://127.0.0.1:8003/api/notify -H 'X-Notify-Key: <key>' … -d '{…提醒文本…}'" --name <名>`（`in` 前缀=一次性，`1m`/`30m` 是循环，别混）。

### 14:55 收官批：一键起停 + relay 自愈

- **一键起停**（项目 `tools/`）：`moji-start.ps1` / `moji-stop.ps1`（hub=隐藏 wsl.exe 前台托管 + relay 幂等；stop 杀 relay→宿主→pkill 兜底）。三个坑记档：wsl.exe 短命会话连坐杀 setsid 子进程、三层引号吞 `$PATH`、登录 shell 无 ffmpeg——全部以「WSL 侧助手脚本 + 固定 PATH + 前台托管」定案。
- **relay 踢醒补丁**（`c772ee71`，feat/xiaozhi-relay）：板子残链死锁（自以为链着→不重播；新 relay 只等 hello）拔线才能解——现在开口 8 s 无 hello 自动发 T_CLOSE，板子 5 s 内重播，14 s 全链自愈。任意重启顺序自愈。
- **今日总账**：语音全链（ASR 真凶=空壳模型，串口互串与踢醒为真修复）、ONNX int8（RSS -62%、延迟 -75%）、单次会话、天气、告别语静默、新提示词+emoji 脸、三态脸+闲置时间轴、消息提醒三事件+固定话术缓存、cron 提醒模板、一键起停。全部真机验收。
- **运行手册**：日常起 `moji-start.ps1`、停 `moji-stop.ps1`；提醒模板与全部坑见技能 `esp32s3-device/references/movecall-moji-esp32s3/xiaozhi-notify-hub.md`。

## 15. 2026-12-07 发布：GitHub 伞仓 Xiaozhi-Reminder-Moji v0.1

- 仓库 https://github.com/blacksamuraiiii/Xiaozhi-Reminder-Moji（public，Release v0.1）。
- 结构：README + .gitignore + notes/ + tools/，两个 fork 以 **git submodule** 锚定（固件 `503911a`@feat/usb-serial、服务端 `802761b`@feat/notify-hub）；relay 已收编进 `tools/`，README 单列引用。
- 隐私清扫过闸：notes/tools 无密钥无 MAC 无内网 IP（唯一命中是占位符示例）；11 份历史日志移入 `logs/`（gitignored），现役 relay-moji.log / xiaozhi-hub.log 留根目录由 `*.log` 规则兜底；真实 key 只存服务端 `data/.config.yaml`（本地不入库）。
- Release 说明按「正式版一条」口径，不逐条罗列。

### 15:20 收官二批：bat 化、自启、日志时间轴、agent/ 目录

- **双击入口**（tools/，GBK+chcp936+%SystemRoot% 老项目定案）：start/stop/restart.bat 薄壳包 ps1；server-enable/disable.bat 管登录自启。schtasks ONLOGON 实测「拒绝访问」要提权 → 改 Startup 文件夹 + moji-autostart.vbs 隐藏启动器（零提权），双向实测通过，默认开启。
- **日志时间轴**：起停脚本改为每次启动写 `logs/hub-<时间戳>.log` / `logs/relay-<时间戳>.log`；13 份历史数字件按 mtime 改名归位，根目录清零。
- **agent/ 目录**（用户定案）：`agent/<name>/` 按助手分家存接入件；首批 `agent/hermes/`（hook-notify.sh v0.7 + 安装 README 含 config.yaml 接线原文），后续 DSH/workbuddy 各建子目录。
- restart.bat 未整条实测（其两组成部分 stop.bat/start.bat 本小时各自实测通过，纯拼接）。
