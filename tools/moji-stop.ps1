# Stop the xiaozhi reminder board's chain: relay first (frees COM), then the hub.
# Only touches the xiaozhi relay (target :8000) and the hub listening on 8000.
#   powershell -File moji-stop.ps1
$ErrorActionPreference = 'Continue'

# 1. Relay: kill only the one bridging to the xiaozhi hub.
$relays = Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -like '*usb_relay.py*--target*ws://127.0.0.1:8000*' }
if ($relays) {
    $relays | ForEach-Object {
        Write-Host ("relay: killing pid " + $_.ProcessId)
        Stop-Process -Id $_.ProcessId -Force
    }
} else {
    Write-Host 'relay: not running'
}

# 2. Hub: kill the hosting wsl.exe (moji-start-hub.sh in its command line)...
$hosts = Get-CimInstance Win32_Process |
    Where-Object { $_.Name -eq 'wsl.exe' -and $_.CommandLine -like '*moji-start-hub.sh*' }
if ($hosts) {
    $hosts | ForEach-Object {
        Write-Host ("hub host: killing pid " + $_.ProcessId)
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
} else {
    Write-Host 'hub host: not running'
}

# ...then any hub python still alive inside WSL (earlier launch styles).
# Match the venv interpreter + app.py, not every process that mentions both strings
# (an editor with .../xiaozhi-server/.../app.py would otherwise be killed, review m8).
wsl.exe -e bash -lc "pkill -f 'xiaozhi-server/bin/python app.py' && echo 'hub: stopped' || echo 'hub: not running'"

Write-Host 'done: board is standalone now (wake word still detected on-device).'
