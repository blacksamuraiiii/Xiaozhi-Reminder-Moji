#!/usr/bin/env python3
"""生成固定通知话术的整句缓存音频（3 动作 × n agent，共 3N 条）。

整句合成保证语流连贯（名字与动作之间没有拼接停顿），面板只在
「消息中台」页展示 3 条动作，agent 维度由本脚本的文件名约定覆盖。

用法（用中台同一个 venv，需联网——EdgeTTS 在线合成）：

    ~/.venvs/xiaozhi-server/bin/python tools/gen-notify-audio.py \
        [--voice zh-CN-XiaoxiaoNeural] [--out <中台>/config/assets]

输出（24 kHz 单声道 wav，与板子输出采样率一致；文件名与服务端
notifyHandle.FIXED_NOTIFY_AUDIO 的默认映射逐字对应）：

    hook_notify_done.wav       hook_notify_approval.wav       hook_notify_clarify.wav
    dsh_notify_done.wav        dsh_notify_approval.wav        dsh_notify_clarify.wav
    workbuddy_notify_done.wav  workbuddy_notify_approval.wav  workbuddy_notify_clarify.wav

新增 agent：在 AGENTS 里加一行（名字, 名字与动作之间的分隔符, 文件名前缀），
重跑本脚本，并把 3 条文本加进 notifyHandle.FIXED_NOTIFY_AUDIO。
"""

import argparse
import asyncio
import os
import shutil
import subprocess
import sys
import tempfile

# 分隔符必须与 hook 发来的文本一致：Hermes 带空格，DSH / WorkBuddy 不带。
AGENTS = [
    ("Hermes", " ", "hook_notify"),
    ("DSH", "", "dsh_notify"),
    ("WorkBuddy", "", "workbuddy_notify"),
]
ACTIONS = [
    ("任务已完成", "done"),
    ("需要你授权", "approval"),
    ("需要你做出选择", "clarify"),
]


def find_ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found
    home = os.path.expanduser("~")
    tools_dir = os.path.join(home, ".hermes", "tools")
    if os.path.isdir(tools_dir):
        for name in sorted(os.listdir(tools_dir)):
            if name.startswith("ffmpeg-"):
                candidate = os.path.join(tools_dir, name, "bin", "ffmpeg")
                if os.path.isfile(candidate):
                    return candidate
    return None


async def synth(text, out_wav, voice, ffmpeg):
    import edge_tts

    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        mp3 = tmp.name
    try:
        await edge_tts.Communicate(text, voice).save(mp3)
        result = subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error", "-i", mp3, "-ar", "24000", "-ac", "1", out_wav],
            capture_output=True, text=True, timeout=60,
        )
        if result.returncode != 0:
            raise RuntimeError(f"ffmpeg 转 wav 失败：{result.stderr.strip()[-300:]}")
    finally:
        try:
            os.remove(mp3)
        except OSError:
            pass


def default_assets_dir():
    here = os.path.dirname(os.path.abspath(__file__))
    umbrella = os.path.dirname(here)
    return os.path.join(
        umbrella, "xiaozhi-esp32-moji-server", "main", "xiaozhi-server", "config", "assets"
    )


async def main():
    parser = argparse.ArgumentParser(description="生成固定通知话术整句音频（3 动作 × n agent）")
    parser.add_argument("--voice", default="zh-CN-XiaoxiaoNeural", help="EdgeTTS 音色，默认 zh-CN-XiaoxiaoNeural")
    parser.add_argument("--out", default=None, help="输出目录，默认自动推导到中台 config/assets")
    args = parser.parse_args()

    out_dir = args.out or default_assets_dir()
    os.makedirs(out_dir, exist_ok=True)
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        print("找不到 ffmpeg（PATH 或 ~/.hermes/tools/ffmpeg-*/bin）", file=sys.stderr)
        return 1

    jobs = []
    for agent, sep, prefix in AGENTS:
        for action, stem in ACTIONS:
            text = f"{agent}{sep}{action}"
            jobs.append((text, os.path.join(out_dir, f"{prefix}_{stem}.wav")))

    for text, path in jobs:
        try:
            await synth(text, path, args.voice, ffmpeg)
            size = os.path.getsize(path)
            if size < 1024:
                print(f"警告：{os.path.basename(path)} 只有 {size} 字节", file=sys.stderr)
            print(f"ok {os.path.basename(path)}  {size / 1024:.1f} KB  「{text}」")
        except Exception as exc:  # noqa: BLE001
            print(f"失败 {os.path.basename(path)}：{exc}", file=sys.stderr)
            return 1
    print(f"\n完成：{len(jobs)} 条 → {out_dir}")
    print("新增 agent：在 AGENTS 里加一行（分隔符照 hook 文本），重跑本脚本，并把 3 条文本加进 FIXED_NOTIFY_AUDIO。")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
