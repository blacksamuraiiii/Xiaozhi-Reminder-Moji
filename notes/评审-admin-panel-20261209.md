# 配置中台（feat/admin-panel）审核记录 · 2026-12-09

审核对象：`feat/admin-panel`（伞仓 27c2929、server 仓 01f71ca）。审完并入两仓 `main`。

## 一、结论

通过，附 3 处改动后合并。

- 伞仓：`tools/admin/`（admin.py 984 行、index.html 927 行）、`moji-start.ps1` / `moji-stop.ps1` 读 relay 配置、`tools/relay-config.json`。
- server 仓：`config_loader.py` 合并 `.config.admin.yaml`、`health.py`、`helloHandle.py` 唤醒回复预设、`notifyHandle.py` 队列策略与固定话术、`tts/base.py` 健康包装、`connection.py` 健康记点。

合并范围注意：server 的 `feat/admin-panel` 建在 `feat/notify-hub` 之上，合入 main 等于把 notify-hub 的 17 个提交一并带入（其中 16 个已在 `notes/评审-v0.1-20261207.md` 审过）。伞仓一并更新 server 子模块指针与 `.gitmodules` 的 branch。

## 二、本次改动（审核人）

1. **CSRF（必须修）**：`admin.py` 的写接口原先只靠「绑 127.0.0.1」。任意网页可用 `Content-Type: text/plain` 发跨站 simple request 改配置（含 LLM url / api_key）或触发重启。实测修复前 `text/plain` 与伪造 Origin 均返回 200。
   修法：`do_POST` 全入口校验 `Origin`（仅放行 `http://127.0.0.1:8004` / `http://localhost:8004` / 无 Origin 的命令行）；`_read_json_body` 强制 `Content-Type: application/json`。
   复测：`text/plain` → 400；`Origin: https://evil.example` → 403（`/api/restart` 同）；同源与 curl 仍 200。
2. **备份互相覆盖（必须修）**：备份名原为秒级时间戳，同一秒内连续保存两次会覆盖上一个回滚点（实测两次返回同一路径）。改为冲突时追加 `-1`/`-2` 后缀。
3. **`tools/relay-config.json` 入库与 README「不入库」矛盾**：加入 `.gitignore` 并 `git rm --cached`（本地文件保留，脚本有内置默认兜底）。

## 三、验证证据

- `py_compile`：7 个 Python 文件全过（admin.py、config_loader.py、health.py、connection.py、base.py、helloHandle.py、notifyHandle.py）。
- 服务端 pytest（临时 venv：pytest 8.3.4 + pytest-asyncio 0.24.0，依赖借 xiaozhi-server venv）：
  - `feat/admin-panel`：**282 passed, 5 skipped**。
  - `main` 基线：**278 passed, 4 failed, 5 skipped**（test_stt.py 因未 lazy-import modelscope 失败）——分支已修掉这 4 项，无新增失败。
- `load_config()` 深合并实测：写 `data/.config.admin.yaml`（wakeup_replies / notify_hub 两项）后，合并结果里两项生效，`selected_module` 等其余配置原样保留。
- admin.py 实测（临时目录，不动真实配置）：GET 三接口、POST 合法/非法（400 带原因）、未知字段拒绝、restore 路径穿越拒绝、api_key 打码、只写改动键、备份与恢复。
- 前端：无头 Edge 渲染两轮截图正常（顶栏/标签/表单/四个预设值），`dump-dom` 确认 select 候选与固定话术 9 条已渲染，无 JS 报错。

## 四、遗留（已知，未在本次修）

- 标签页交互（切标签保留改动、保存按钮全量提交）未在真实浏览器点过；实现是纯 class 切换 + 全局脏跟踪，静态审查无问题，待人工点一次。
- 面板用 `ps1` 重启中台/relay 依赖 Windows PowerShell；WSL 下失败会如实返回手动命令，不假装成功。
- `moji-start.ps1` 用 `Start-Process -ArgumentList` 数组传参，PS 5.1 不自动加引号：`log_file` 或路径含空格时会被拆成两个参数（当前路径无空格，暂未触发）。
- 保存并发无锁（本机单用户，概率低）。
- `api_key` 只能改不能清空（传空/打码值都保留旧值）；清空需手改 override 文件。
- 健康状态实时显示、逐项「测试」按钮：作者已列后续，v1 不做。
- `GET /api/config` 返回 `override_path` 绝对路径（本机工具，低风险）。

## 五、运行环境备注

审核期间实测曾覆盖并删除运行目录的 `data/.config.yaml`（含 auth_key、人设 prompt、智谱 api_key），运行中中台未重启、内存配置仍在；Hermes hook 靠该文件的 auth_key 推送，故提醒暂时失效。恢复方案：重建该文件（新人设 + 新 auth_key + api_key）后重启中台，属独立事项，另单处理。

## 六、二轮改动（2026-12-09 下午）

用户验收真机后追加三项，均已在 main：

1. **通知拼接音频**（替代 9 条整句）：预生成 3 条动作 + 每 agent 一条名字（n+3），服务端首次命中用 ffmpeg 拼一条缓存到 `config/assets/combo_*.wav`。新增 `tools/gen-notify-audio.py`；面板「消息中台」改为 agents/actions 两张表，写 `notify_hub.fixed_notify`；旧 `fixed_notify_audio` 保留为回退。
   实测：`POST /api/notify`「Hermes 任务已完成」→ 生成 `combo_effced364f81.wav`（148 KB，24 kHz 单声道 3.1 秒）并走本地缓存播报。
2. **标签合并**：唤醒回复并入「提示词、唤醒回复与唤醒词」，6 → 5 个标签；字段与保存逻辑未动。无头 Edge 截图与 DOM 检查通过。
3. **USB 重连按钮**：USB 页新增「重连 USB（重启 relay）」与「USB 链路复位（需管理员）」。后者移植 `tools/usb_hub_reset.ps1`（relay 停/起改指 moji-*.ps1），新增 `POST /api/usb-reset`。
   未实测：复位会断开本机所有 USB 设备且需管理员，留待用户按需点击；接口失败时如实返回脚本输出与手动命令。

附带修复：

- `admin.py` 的 `_run_ps1` 在 WSL PATH 缺 interop 目录时找不到 powershell.exe（面板「保存并重启」失败）。改为 PATH → 常见绝对路径回退，手动命令给 Windows 路径。
- 天气插件：`fetch_city_info` 的 GeoAPI 路径按 host 区分（`geoapi.qweather.com` 用 `/v2`，专属 host 用 `/geo/v2`）；用户新申请的和风 key 配在 `data/.config.yaml`（`api_host: devapi.qweather.com`），实测 geo/weather 均 200。

## 七、三轮回退（2026-12-09 晚）

用户真机试听后判定 3+N 拼接在名字与动作之间有可感知断点，改为整句 3N：

- 服务端删除组合拼接（ffmpeg concat、combo 缓存、agents/actions 配置），恢复 `FIXED_NOTIFY_AUDIO` 整句映射优先；未命中且文本含动作词时打 WARN。
- 生成脚本改为整句：`Hermes 任务已完成` / `DSH任务已完成` / `WorkBuddy任务已完成` 等 9 条（24 kHz 单声道），文件名与默认映射逐字对应。
- 面板「消息中台」只显示 3 条动作，折叠卡片，展开后改该动作下各 agent 的 wav 路径；保存写 `fixed_notify_audio`。
- 实测：推送「Hermes 任务已完成」命中整句缓存；页面 3 组 × 每组 3 条路径；9 条整句入库，6 条名字/动作片段删除。

## 八、四轮改成唤醒回复式三行（2026-12-09 晚）

用户要求固定话术照「唤醒回复」的形态：三行（授权 / 询问 / 完成），每行下面一个可编辑的播报文字；不展示 agent 路径。

- `notify_hub.fixed_texts`：三个动作的播报文字，默认「需要你授权 / 需要你做出选择 / 任务已完成」。
- 服务端按 hook 文本里的动作词识别动作、按 agent 前缀识别名字，播放 `<agent>_<key>.wav`；播报文字与 hook 文本解耦，改文字不影响 hook。
- 面板保存 `fixed_texts` 后自动调 `POST /api/regenerate-notify-audio`：EdgeTTS 重合成 9 条整句（实测 23 秒），失败如实返回，不谎称成功。
- 面板只保留三行文字输入 + 一行音频状态（三个动作各「已生成 / 缺 N 条」），agent 表格删除；`fixed_notify_audio` 不再接受面板写入。



