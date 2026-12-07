#!/bin/bash
# Hermes hook 通知弹窗脚本（v0.4 — 子代理过滤）
# 读取 stdin JSON 判断是否弹窗及弹窗内容
#
# 用法: hook-notify.sh        ← 不再传参数，脚本自判断
# 事件通过 stdin JSON 传入
#
# 变更记录（版本号 + 日期）：
# v0.1 (2026-07): 初版，on_session_end 回答完成弹窗
# v0.2 (2026-08-09): 智能版，检查 completed 字段 + terminal/approval 探针
# v0.3 (2026-08-27): 审批修复（含无引号版）
#   - 命令/描述从 extra 对象读取（字段在 extra 不在顶层，修复取不到命令的 bug）
#   - surface=smart 的决策前观察者事件不弹窗（该命令会被辅助 LLM 自动批准）
#   - 只有真正需要人工审批（surface=cli/gateway）才弹 Windows 通知
# v0.4 (2026-09-01): on_session_end 分支过滤子代理（platform=subagent 不弹）
# v0.5 (2026-10-27): 开发板（gadget profile / platform=gadget）一律不弹窗——
#   那块屏的对话在电脑上弹「回答完成」没有意义，且每句都弹会把通知刷满。
# v0.6 (2026-12-07): 三事件同步推送小智提醒板（POST /api/notify）——
#   审批→silly、提问→shocked、办完→excited；Windows 弹窗照旧，板子多一路渲染。
#   脸映射沿用老项目 DSH-emoji 的定案（hermes-gadget notify.py REMINDER_LOOKS）。

STDIN=$(cat)

# 小智提醒板推送：notify_board <emotion> <text>；中台不在线时静默失败
notify_board() {
    local EMOTION="$1" TEXT="$2" KEY
    KEY=$(grep -oP 'auth_key: "\K[^"]+' \
        "/mnt/c/Users/black_samurai/Documents/code/Project/202612Xiaozhi-Reminder-Moji/xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml" 2>/dev/null)
    [ -z "$KEY" ] && return 0
    curl -sS --max-time 2 -X POST http://127.0.0.1:8003/api/notify \
        -H "X-Notify-Key: $KEY" -H "Content-Type: application/json" \
        -d "{\"text\":\"$TEXT\",\"emotion\":\"$EMOTION\",\"kind\":\"speak\",\"source\":\"hermes-hook\"}" \
        >/dev/null 2>&1 || true
}

# 临时调试：记录每次 hook 触发的原始 payload（验证 v0.4 后删除）
echo "[$(date '+%F %T')] event=$EVENT payload=$(echo "$STDIN" | head -c 600)" >> /tmp/hermes-hook-debug.log

EVENT=$(echo "$STDIN" | jq -r '.hook_event_name // "unknown"')

# v0.5: 开发板的会话与这台电脑无关。profile 侧与环境侧各判一次，两条路由都拦得住。
case "${HERMES_HOME:-}" in
    */profiles/gadget*) exit 0 ;;
esac
PLATFORM_EARLY=$(echo "$STDIN" | jq -r '.extra.platform // ""')
[ "$PLATFORM_EARLY" = "gadget" ] && exit 0

# WSL 兼容：避免当前目录是 UNC 路径时 cmd.exe 报错
cd /mnt/c/ 2>/dev/null || true

case "$EVENT" in
    # ── 回答完成：只有真正产生最终回复时才弹窗 ──
    on_session_end)
        COMPLETED=$(echo "$STDIN" | jq -r '.extra.completed // "false"')
        [ "$COMPLETED" != "true" ] && exit 0
        # v0.4 (2026-09-01): 子代理完成不弹窗，只主会话完成弹（delegate_task 子代理 platform=subagent）
        PLATFORM=$(echo "$STDIN" | jq -r '.extra.platform // ""')
        [ "$PLATFORM" = "subagent" ] && exit 0
        # v0.7 (2026-12-07): 后台 cron 任务不播报完成——每跑一次就喊「任务已完成」是噪音；
        # 提醒内容走各自的推送路径（cron job 的 prompt 自带 curl 推送）。
        TASK_ID=$(echo "$STDIN" | jq -r '.extra.task_id // ""')
        case "$TASK_ID" in cron:*) exit 0 ;; esac
        cmd.exe /c "msg * Hermes 回答完成" 2>/dev/null
        notify_board excited "Hermes 任务已完成"
        ;;

    # ── 授权审批：危险命令待用户确认 ──
    pre_approval_request)
        # smart 模式决策前的观察者事件（surface=smart）不弹窗——该命令会被
        # 辅助 LLM 自动批准；只有真正需要人工审批（surface=cli/gateway）才弹。
        SURFACE=$(echo "$STDIN" | jq -r '.extra.surface // ""')
        [ "$SURFACE" = "smart" ] && exit 0
        # 命令/描述在 payload 的 extra 对象里（顶层只有 tool_name/args 等核心键）
        CMD=$(echo "$STDIN" | jq -r '.extra.command // ""' | head -c 120)
        DESC=$(echo "$STDIN" | jq -r '.extra.description // ""' | head -c 80)
        if [ -n "$CMD" ]; then
            MESSAGE="Hermes 需要你授权审批
${CMD}"
        elif [ -n "$DESC" ]; then
            MESSAGE="Hermes 需要你授权审批 (${DESC})"
        else
            MESSAGE="Hermes 需要你授权审批"
        fi
        cmd.exe /c "msg * ${MESSAGE}" 2>/dev/null
        notify_board silly "Hermes 需要你授权"
        ;;

    # ── 工具调用预告：需要你做选择时才弹窗 ──
    pre_tool_call)
        TOOL=$(echo "$STDIN" | jq -r '.tool_name // ""')
        if [ "$TOOL" = "clarify" ]; then
            cmd.exe /c "msg * Hermes 需要你做选择" 2>/dev/null
            notify_board shocked "Hermes 需要你做出选择"
        fi
        ;;
esac
exit 0
