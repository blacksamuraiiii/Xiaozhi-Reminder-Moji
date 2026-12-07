#!/bin/bash
# 生成 WorkBuddy 三句固定话术的本地缓存音频（config/assets/workbuddy_notify_*.wav），
# 中台 notifyHandle.py 的 FIXED_NOTIFY_AUDIO 直接引用这三份，命中后直发音频、零外呼。
#
# 文本必须与 agent/WorkBuddy/notify.mjs 的 EVENTS.*.text 逐字一致，否则命中不了缓存
# （会退回 EdgeTTS 现合成，只是慢一两秒，不算错）。
#
# 用法（Windows 侧）：wsl -e bash /mnt/c/…/agent/WorkBuddy/gen-notify-wav.sh
# 生成的音频进入 xiaozhi-esp32-moji-server 子模块，属未跟踪文件；重新克隆后需再跑一次。
set -euo pipefail

PY="$HOME/.venvs/xiaozhi-server/bin/python"
# 中台进程的 PATH 里就带着这把静态 ffmpeg；venv 的 bin 里没有。
FFMPEG="$HOME/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg"
[ -x "$FFMPEG" ] || FFMPEG="$(command -v ffmpeg || true)"
[ -n "$FFMPEG" ] || { echo "找不到 ffmpeg" >&2; exit 1; }
[ -x "$PY" ] || { echo "找不到中台 venv：$PY" >&2; exit 1; }

VOICE="zh-CN-XiaoxiaoNeural"   # 与中台 config.yaml 的 EdgeTTS.voice 一致
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$REPO/xiaozhi-esp32-moji-server/main/xiaozhi-server/config/assets"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

[ -d "$OUT" ] || { echo "中台 assets 目录不存在：$OUT" >&2; exit 1; }

gen() {
    local text="$1"
    local name="$2"
    local attempt
    # edge-tts 偶发 NoAudioReceived（服务端抽风），重试三次再判失败
    for attempt in 1 2 3; do
        if "$PY" -m edge_tts --voice "$VOICE" --text "$text" --write-media "$TMP/$name.mp3" >/dev/null 2>&1 \
            && [ -s "$TMP/$name.mp3" ]; then
            break
        fi
        [ "$attempt" = 3 ] && { echo "edge-tts 合成失败：$text" >&2; exit 1; }
        sleep 2
    done
    # 首部 500 ms 静音：板子从 idle 进 speaking 的头 200 ms 解码/功放不稳，连接后第一条
    # 提醒的首字会被拖出颤音（200 ms 试过不够，500 ms 实测干净）；尾部 200 ms 防止尾字被 stop 截断。
    "$FFMPEG" -y -loglevel error -i "$TMP/$name.mp3" \
        -af "adelay=500:all=1,apad=pad_dur=0.20" \
        -ar 24000 -ac 1 -c:a pcm_s16le "$OUT/$name.wav"
    printf '%s  %s bytes  %s\n' "$name.wav" "$(stat -c %s "$OUT/$name.wav")" "$text"
}

gen "WorkBuddy需要你授权" workbuddy_notify_approval
gen "WorkBuddy需要你做出选择" workbuddy_notify_clarify
gen "WorkBuddy任务已完成" workbuddy_notify_done

echo "完成；中台需重启才会加载新的 FIXED_NOTIFY_AUDIO 映射。"
