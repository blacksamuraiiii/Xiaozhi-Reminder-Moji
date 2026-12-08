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

# 2. Hub: 停 hub 的逻辑集中在 moji-hub.ps1（单一真源）。
& (Join-Path $PSScriptRoot 'moji-hub.ps1') stop

Write-Host 'done: board is standalone now (wake word still detected on-device).'
