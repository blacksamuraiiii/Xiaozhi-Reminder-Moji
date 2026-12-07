#!/bin/bash
# 生成 Hermes 三句固定话术的本地缓存音频（hook_notify_*.wav），中台
# notifyHandle.py 的 FIXED_NOTIFY_AUDIO 直接引用这三份。
#
# 文本必须与 agent/hermes/hook-notify.sh 的 notify_board 调用逐字一致，否则命中不了
# 缓存，会退回 EdgeTTS 现合成（慢一两秒，不算错）。
#
# 参数与 agent/DSH/gen-notify-wav.sh 保持一致：EdgeTTS 同一声线、24 kHz 单声道 PCM。
# 旧的 16 kHz 版本听起来发闷/发颤，与 DSH/WorkBuddy 的 24 kHz 缓存不一致。
#
# 用法：bash agent/hermes/gen-notify-wav.sh
# 生成的文件在服务端子模块里，属未跟踪文件（*.wav 被 gitignore）；重新克隆后需再跑一次。
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PY="$HOME/.venvs/xiaozhi-server/bin/python"
FFMPEG="$HOME/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg"
[ -x "$FFMPEG" ] || FFMPEG="$(command -v ffmpeg || true)"
[ -n "$FFMPEG" ] || { echo "找不到 ffmpeg" >&2; exit 1; }

VOICE="zh-CN-XiaoxiaoNeural"   # 与 config.yaml 的 EdgeTTS.voice 一致
OUT="$REPO/xiaozhi-esp32-moji-server/main/xiaozhi-server/config/assets"
TMP="$(mktemp -d)"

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
    # 首句静音 500 ms：实测“连接后的第一条提醒”首字会抖，后续正常——板子从 idle 进
    # speaking 时解码/功放还没稳住，200 ms 不够；尾部留 200 ms 防止最后一个字被 stop 截断。
    "$FFMPEG" -y -loglevel error -i "$TMP/$name.mp3" \
        -af "adelay=500:all=1,apad=pad_dur=0.20" \
        -ar 24000 -ac 1 -c:a pcm_s16le "$OUT/$name.wav"
    printf '%s  %s bytes  %s\n' "$name.wav" "$(stat -c %s "$OUT/$name.wav")" "$text"
}

gen "Hermes 需要你授权" hook_notify_approval
gen "Hermes 需要你做出选择" hook_notify_clarify
gen "Hermes 任务已完成" hook_notify_done

rm -rf "$TMP"
echo "完成；中台需重启才会加载新的缓存音频。"
