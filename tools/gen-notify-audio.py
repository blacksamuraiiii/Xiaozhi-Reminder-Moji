#!/usr/bin/env python3
"""生成通知拼接音频：3 条动作 + 每个 agent 一条名字（n+3 条，替代 n×3 整句）。

用法（用中台同一个 venv，需联网——EdgeTTS 在线合成）：

    ~/.venvs/xiaozhi-server/bin/python tools/gen-notify-audio.py \
        [--voice zh-CN-XiaoxiaoNeural] [--out <中台>/config/assets]

输出（24 kHz 单声道 wav，与板子输出采样率一致）：
    name_hermes.wav  name_dsh.wav  name_workbuddy.wav
    action_done.wav  action_approval.wav  action_clarify.wav

组合音频不预生成：服务端收到「<agent><动作>」时首次用 ffmpeg 拼一条并缓存到
config/assets/combo_*.wav。新增 agent 只需在配置里加名字 + 跑一次本脚本。
"""

import argparse
import asyncio
import os
import shutil
import subprocess
import sys
import tempfile

AGENTS = [
    ("Hermes", "name_hermes"),
    ("DSH", "name_dsh"),
    ("WorkBuddy", "name_workbuddy"),
]
ACTIONS = [
    ("任务已完成", "action_done"),
    ("需要你授权", "action_approval"),
    ("需要你做出选择", "action_clarify"),
]


def find_ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found
    home = os.path.expanduser("~")
    for name in sorted(os.listdir(os.path.join(home, ".hermes", "tools")) if os.path.isdir(os.path.join(home, ".hermes", "tools")) else []):
        if name.startswith("ffmpeg-"):
            candidate = os.path.join(home, ".hermes", "tools", name, "bin", "ffmpeg")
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
    parser = argparse.ArgumentParser(description="生成通知拼接音频（3 动作 + n agent 名）")
    parser.add_argument("--voice", default="zh-CN-XiaoxiaoNeural", help="EdgeTTS 音色，默认 zh-CN-XiaoxiaoNeural")
    parser.add_argument("--out", default=None, help="输出目录，默认自动推导到中台 config/assets")
    args = parser.parse_args()

    out_dir = args.out or default_assets_dir()
    os.makedirs(out_dir, exist_ok=True)
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        print("找不到 ffmpeg（PATH 或 ~/.hermes/tools/ffmpeg-*/bin）", file=sys.stderr)
        return 1

    jobs = [(text, os.path.join(out_dir, f"{stem}.wav")) for text, stem in AGENTS]
    jobs += [(text, os.path.join(out_dir, f"{stem}.wav")) for text, stem in ACTIONS]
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
    print("新增 agent：在上面的 AGENTS 里加一行（或直接放 name_<x>.wav 并在面板登记），重跑本脚本。")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
