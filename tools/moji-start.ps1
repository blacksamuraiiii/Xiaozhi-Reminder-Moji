# Start the xiaozhi reminder board's whole chain: hub (WSL) + USB relay (Windows).
# Idempotent: safe to run any time; prints what is already up.
#   powershell -File moji-start.ps1          (or right-click Run with PowerShell)
#   stop with moji-stop.ps1
$ErrorActionPreference = 'Stop'

$hubVenv   = '/home/black_samurai/.venvs/xiaozhi-server/bin/python'
$hubDir    = '/mnt/c/Users/black_samurai/Documents/code/Project/202612Xiaozhi-Reminder-Moji/xiaozhi-esp32-moji-server/main/xiaozhi-server'
$hubLog    = '/mnt/c/Users/black_samurai/Documents/code/Project/202612Xiaozhi-Reminder-Moji/xiaozhi-hub.log'
$relayPy   = 'C:\Users\black_samurai\miniconda3\envs\gadget-relay\pythonw.exe'
$relayDir  = 'C:\Users\black_samurai\Documents\code\Project\202612Xiaozhi-Reminder-Moji\tools\usb_relay.py'
$relayLog  = 'C:\Users\black_samurai\Documents\code\Project\202612Xiaozhi-Reminder-Moji\relay-moji.log'

# 1. Hub (WSL): a hidden wsl.exe process hosts the hub in the foreground via
#    the helper script - no daemonize tricks, the wsl.exe IS the service handle.
$hubSh = '/mnt/c/Users/black_samurai/Documents/code/Project/202612Xiaozhi-Reminder-Moji/tools/moji-start-hub.sh'
$hubUp = wsl.exe -e bash -lc "ss -tln | grep -q ':8000 ' && echo up || echo down"
if ($hubUp -match 'up') {
    Write-Host 'hub: already up (port 8000)'
} else {
    Start-Process -FilePath 'wsl.exe' -WindowStyle Hidden -ArgumentList @('-e', 'bash', $hubSh)
    Write-Host 'hub: starting (models load ~40 s; watch the log for "server listening")'
}

# 2. Relay (Windows): idempotent, same trick as the gadget project's relay_start.ps1.
# Log naming: per-launch timestamp under logs/ (no more numbered generations).
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$relayLog = "C:\Users\black_samurai\Documents\code\Project\202612Xiaozhi-Reminder-Moji\logs\relay-$stamp.log"
$running = Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -like '*usb_relay.py*--target*ws://127.0.0.1:8000*' }
if ($running) {
    Write-Host ("relay: already up (pid " + (($running | ForEach-Object ProcessId) -join ',') + ")")
} else {
    Start-Process -FilePath $relayPy -WindowStyle Hidden -ArgumentList @(
        $relayDir, '--target', 'ws://127.0.0.1:8000',
        '--vid', '0x303A', '--pid', '0x1001',
        '--log-file', $relayLog
    )
    Write-Host 'relay: started (hunts the board by VID:PID; it re-announces every 5 s)'
}

Write-Host 'done: board link self-heals - hello -> dial -> registered.'
