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
3. **前提**：中台在线（项目根 `tools\start.bat` 双击即起）。`X-Notify-Key` 与板子地址由脚本运行时从中台 `main/xiaozhi-server/data/.config.yaml` 读取，无需手工配置；中台不在线时推送静默失败，不影响弹窗。

## 验证

- 随便和 Hermes 聊一轮，会话结束 → 板子播「Hermes 任务已完成」并回待机。
- 触发一次需要审批的命令 → 板子出 silly 脸说「Hermes 需要你授权」。

## 说明

- 调试尾巴：脚本每次触发把 payload 记到 `/tmp/hermes-hook-debug.log`（脚本内一行 echo，不需要可删）。
- `pre_tool_call` 的 `matcher: terminal` 接线只为记录 payload 调试用，不驱动板子，可不接。
- **目录约定**：`agent/<name>/` 按助手分家——后续接 DSH、workbuddy 时各建 `agent/dsh/`、`agent/workbuddy/` 存放对应接入件。
