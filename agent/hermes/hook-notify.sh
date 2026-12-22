#!/bin/bash
# Hermes hook 通知弹窗脚本（v1.0 — 语音呼名会话静默，按 source=tool + VOICE_HINT 判定）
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
# v0.7 (2026-12-07): 评审修补——jq 前置检查、JSON 用 jq 构建、按字符截断（不再
#   用 head -c 切坏中文）、调试行移到 EVENT 之后且默认关闭、key 路径可环境变量覆盖。
# v0.8 (2026-12-17): 小智语音呼名一次性调用（hermes_bridge 起的 `hermes chat -q ... --source tool`）
#   全事件静默：回答由桥接自己播报，审批走 --yolo、headless 下不调 clarify，不再弹窗/推板子。
#   环境变量传不进 hook 子进程（hook 跑在 gateway 进程），按 session_id 查 state.db 的 source 判断。
# v0.9 (2026-12-18): 三类弹窗文案固定且与板子语音逐字一致（完成任务已完成 / 授权需要你授权 /
#   选择需要你做出选择）；授权不再拼接待审批命令/描述；
#   popup 改成分参数调用 cmd.exe，弹窗文字不再带双引号。
# v1.0 (2026-12-22): 静默口径收窄——不再只凭 `source=tool` 判定：语音呼名会话的
#   首条 user 消息必带中台 VOICE_HINT（「回复会被语音播报」），按 source=tool +
#   该标记命中才静默；其他 `--source tool` 调用不再误杀（muse 评审）。
#   注：`--source` 只接受 gateway 支持的内置来源，自定义值会报 Gateway does not support source。

STDIN=$(cat)

# jq 是硬依赖；缺了它以前是全程静默 exit 0，Hermes 侧看不出任何异常。
if ! command -v jq >/dev/null 2>&1; then
    echo "hook-notify: jq 未安装，弹窗与板子推送均跳过" >&2
    exit 0
fi

# 中台配置位置：默认本机部署路径，可用 XIAOZHI_CONFIG 覆盖（换目录/换机器时）。
XIAOZHI_CONFIG=${XIAOZHI_CONFIG:-/mnt/c/Users/black_samurai/Documents/code/project/202612Xiaozhi-Reminder-Moji/xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml}

# 小智提醒板推送：notify_board <emotion> <text>；中台不在线时静默失败
notify_board() {
    local EMOTION="$1" TEXT="$2" KEY PAYLOAD
    KEY=$(grep -oP 'auth_key: "\K[^"]+' "$XIAOZHI_CONFIG" 2>/dev/null)
    if [ -z "$KEY" ]; then
        # 以前这里静默返回，和中台不在线表现一样；至少留一行 stderr。
        echo "hook-notify: 读不到 server.auth_key（$XIAOZHI_CONFIG），跳过板子推送" >&2
        return 0
    fi
    # jq 构建 JSON：引号、换行、中文一次转义，不再靠字符串拼接。
    PAYLOAD=$(jq -n --arg text "$TEXT" --arg emotion "$EMOTION" \
        '{text:$text,emotion:$emotion,kind:"speak",source:"hermes-hook"}')
    curl -sS --max-time 2 -X POST http://127.0.0.1:8003/api/notify \
        -H "X-Notify-Key: $KEY" -H "Content-Type: application/json" \
        -d "$PAYLOAD" >/dev/null 2>&1 || true
}

# Windows 弹窗：参数分开传，不经一层嵌套引号。以前写 cmd.exe /c "msg * \"$text\""，
# WSL 互操作把内层引号转义成 \"，cmd 原样交给 msg，弹窗文字就带上了双引号。
popup() {
    local text="${1//$'\n'/  }"
    text="${text//\"/\'}"
    text="${text//&/＋}"
    text="${text//|/｜}"
    text="${text//</＜}"
    text="${text//>/＞}"
    cmd.exe /c msg "*" "$text" 2>/dev/null
}

EVENT=$(jq -r '.hook_event_name // "unknown"' <<<"$STDIN")

# v1.0: 判断本会话是否语音呼名一次性调用：state.db 里 sessions.source == 'tool'，且该会话
# 首条 user 消息含中台加的 VOICE_HINT（「回复会被语音播报」）。只认 tool 太宽（别的
# --source tool 调用也被静默），而自定义 --source 会被 gateway 拒绝，故用提示词标记收窄。
# 只在这三类事件真正要动作前调用，不要放脚本顶层（pre_tool_call 每个工具调用都触发，
# 每次都起 python 查库会拖慢所有工具调用）。
is_voice_bridge_session() {
    local sid db py
    sid=$(jq -r '.session_id // ""' <<<"$STDIN")
    [ -z "$sid" ] && return 1
    db="${HERMES_HOME:-$HOME/.hermes}/state.db"
    [ -f "$db" ] || return 1
    py=$(command -v python3 || command -v python) || return 1
    "$py" - "$db" "$sid" 2>/dev/null <<'PY' | grep -qx 'voice'
import sqlite3, sys
try:
    con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
    row = con.execute("select source from sessions where id=?", (sys.argv[2],)).fetchone()
    if not row or row[0] != "tool":
        print("")
    else:
        hit = con.execute(
            "select 1 from messages where session_id=? and role='user' and content like ? limit 1",
            (sys.argv[2], "%回复会被语音播报%"),
        ).fetchone()
        print("voice" if hit else "")
except Exception:
    print("")
PY
}

# 调试尾巴：默认关闭（以前每个 hook 都写 /tmp，无界增长且 event 字段恒空）。
if [ -n "${XIAOZHI_HOOK_DEBUG:-}" ]; then
    printf '[%s] event=%s payload=%s\n' "$(date '+%F %T')" "$EVENT" "${STDIN:0:600}" \
        >> "${XIAOZHI_HOOK_DEBUG_LOG:-/tmp/hermes-hook-debug.log}"
fi

# v0.5: 开发板的会话与这台电脑无关。profile 侧与环境侧各判一次，两条路由都拦得住。
case "${HERMES_HOME:-}" in
    */profiles/gadget*) exit 0 ;;
esac
PLATFORM_EARLY=$(jq -r '.extra.platform // ""' <<<"$STDIN")
[ "$PLATFORM_EARLY" = "gadget" ] && exit 0

# WSL 兼容：避免当前目录是 UNC 路径时 cmd.exe 报错
cd /mnt/c/ 2>/dev/null || true

case "$EVENT" in
    # ── 回答完成：只有真正产生最终回复时才弹窗 ──
    on_session_end)
        COMPLETED=$(jq -r '.extra.completed // "false"' <<<"$STDIN")
        [ "$COMPLETED" != "true" ] && exit 0
        # v0.4 (2026-09-01): 子代理完成不弹窗，只主会话完成弹（delegate_task 子代理 platform=subagent）
        PLATFORM=$(jq -r '.extra.platform // ""' <<<"$STDIN")
        [ "$PLATFORM" = "subagent" ] && exit 0
        # v0.7 (2026-12-07): 后台 cron 任务不播报完成——每跑一次就喊「任务已完成」是噪音；
        # 提醒内容走各自的推送路径（cron job 的 prompt 自带 curl 推送）。
        TASK_ID=$(jq -r '.extra.task_id // ""' <<<"$STDIN")
        case "$TASK_ID" in cron:*) exit 0 ;; esac
        if is_voice_bridge_session; then
            [ -n "${XIAOZHI_HOOK_DEBUG:-}" ] && printf '[%s] event=%s voice-session skip\n' \
                "$(date '+%F %T')" "$EVENT" >> "${XIAOZHI_HOOK_DEBUG_LOG:-/tmp/hermes-hook-debug.log}"
            exit 0
        fi
        popup "Hermes 任务已完成"
        notify_board excited "Hermes 任务已完成"
        ;;

    # ── 授权审批：危险命令待用户确认 ──
    pre_approval_request)
        # smart 模式决策前的观察者事件（surface=smart）不弹窗——该命令会被
        # 辅助 LLM 自动批准；只有真正需要人工审批（surface=cli/gateway）才弹。
        SURFACE=$(jq -r '.extra.surface // ""' <<<"$STDIN")
        [ "$SURFACE" = "smart" ] && exit 0
        is_voice_bridge_session && exit 0
        # 弹窗文案固定（v0.9）：不拼接命令/描述，与板子语音逐字一致。
        popup "Hermes 需要你授权"
        notify_board silly "Hermes 需要你授权"
        ;;

    # ── 工具调用预告：需要你做选择时才弹窗 ──
    pre_tool_call)
        TOOL=$(jq -r '.tool_name // ""' <<<"$STDIN")
        if [ "$TOOL" = "clarify" ]; then
            is_voice_bridge_session && exit 0
            popup "Hermes 需要你做出选择"
            notify_board shocked "Hermes 需要你做出选择"
        fi
        ;;
esac
exit 0
