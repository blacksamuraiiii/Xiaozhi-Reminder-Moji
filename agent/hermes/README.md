# agent/hermes — Hermes Agent 侧接入件

Hermes 的三个工作事件实时镜像到小智提醒板（板子出表情脸 + 说一句话），Windows 弹窗行为保持不变。

| 事件 | 板子表现 | 中台表情 |
|---|---|---|
| 危险命令需要审批 | 「Hermes 需要你授权」 | silly |
| 需要用户做选择（clarify） | 「Hermes 需要你做出选择」 | shocked |
| 一轮任务完成 | 「Hermes 任务已完成」 | excited |

后台 cron 任务**不**播报完成（`task_id cron:*` 早退）；三条固定话术预生成在中台 `config/assets/hook_notify_*.wav`，推送零延迟零外呼。

## 安装（三步）

1. **拷脚本**（WSL 侧）：
   ```bash
   cp agent/hermes/hook-notify.sh ~/.hermes/scripts/hook-notify.sh
   chmod +x ~/.hermes/scripts/hook-notify.sh
   ```
2. **接线**：在 Hermes 的 `~/.hermes/config.yaml` 末尾追加（或按需摘选）：
   ```yaml
   hooks:
     on_session_end:
       - command: /home/<user>/.hermes/scripts/hook-notify.sh
         timeout: 10
     pre_approval_request:
       - command: /home/<user>/.hermes/scripts/hook-notify.sh
         timeout: 30
     pre_tool_call:
       - command: /home/<user>/.hermes/scripts/hook-notify.sh
         matcher: clarify
         timeout: 30
   hooks_auto_accept: true   # 或删掉这行、首次触发时逐条批准
   ```
3. **前提**：中台在线（项目根 `tools\start.bat` 双击即起）；`jq` 已安装（脚本开头检查，缺了会往 stderr 写一行并退出）。`X-Notify-Key` 由脚本运行时从中台 `main/xiaozhi-server/data/.config.yaml` 的 `server.auth_key` 读取（路径可用 `XIAOZHI_CONFIG` 覆盖）；板子地址**固定**为 `http://127.0.0.1:8003/api/notify`，不读配置。中台不在线时推送静默失败，不影响弹窗。

## 验证

- 随便和 Hermes 聊一轮，会话结束 → 板子播「Hermes 任务已完成」并回待机。
- 触发一次需要审批的命令 → 板子出 silly 脸说「Hermes 需要你授权」。

## 说明

- 三句固定话术的缓存音频由 `tools/gen-notify-audio.py` 生成（EdgeTTS 同声线、24 kHz 单声道 PCM，与 DSH/WorkBuddy 缓存一致；该脚本是唯一实现，一次出四路 12 条）。旧版是 16 kHz，听感发闷、发颤，已重新生成；换机器或重克隆后跑一次脚本即可。
- 调试尾巴默认关闭：设 `XIAOZHI_HOOK_DEBUG=1` 才会把每次 hook 的 payload 记到 `XIAOZHI_HOOK_DEBUG_LOG`（默认 `/tmp/hermes-hook-debug.log`）。
- 推送带 `source: hermes-hook` 字段，只进中台日志，便于区分 Hermes / DSH 两路。
- **语音呼名一次性调用静默（v1.0）**：中台 `voice_agents.hermes.args` 仍用内置 `--source tool` 调 `hermes chat -q ...`（`--source` 只接受 gateway 支持的内置来源，自定义值会被拒），并给 prompt 追加 `VOICE_HINT`「（回复会被语音播报…）」；hook 查 `state.db` 的 `sessions.source == 'tool'` 且该会话 user 消息含「回复会被语音播报」才在三类事件退出（不弹窗、不推板子）。日常 CLI 会话与其他 `--source tool` 调用不受影响。
- `pre_tool_call` 的 `matcher: terminal` 接线只为记录 payload 调试用，不驱动板子，可不接。
- **目录约定**：`agent/<name>/` 按助手分家——DSH 已接入（`agent/DSH/`），WorkBuddy 已接入
  （`agent/WorkBuddy/`，钩子写进 `~/.workbuddy/settings.json`）。