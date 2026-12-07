#!/bin/bash
# Hub launcher, hosted FOREGROUND by a hidden wsl.exe process (moji-start.ps1
# Start-Process wsl.exe). The wsl.exe process is the service handle: kill it and
# the hub dies; the log still lands in the project dir.
HUB_DIR=/mnt/c/Users/black_samurai/Documents/code/Project/202612Xiaozhi-Reminder-Moji/xiaozhi-esp32-moji-server/main/xiaozhi-server
# Per-boot timestamped log under logs/ (relay logs land there too).
HUB_LOG=/mnt/c/Users/black_samurai/Documents/code/Project/202612Xiaozhi-Reminder-Moji/logs/hub-$(date +%Y%m%d-%H%M%S).log
mkdir -p "$(dirname "$HUB_LOG")"

if ss -tln | grep -q ':8000 '; then
    echo up
    exit 0
fi

cd "$HUB_DIR" || { echo "cd failed"; exit 1; }

# The login shell's PATH has no ffmpeg (it lives in Hermes' tool dir) and the
# hub refuses to boot without it.
export PATH=/home/black_samurai/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

exec /home/black_samurai/.venvs/xiaozhi-server/bin/python app.py > "$HUB_LOG" 2>&1
