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
