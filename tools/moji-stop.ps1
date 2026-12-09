# Stop the xiaozhi reminder board's chain: relay first (frees COM), then the hub.
# Only touches the xiaozhi relay (target :8000) and the hub listening on 8000.
#   powershell -File moji-stop.ps1
$ErrorActionPreference = 'Continue'

# 1. Relay: kill only the one bridging to the xiaozhi hub.
# target 从 tools/relay-config.json 读（与 moji-start.ps1 同源），改了 target 也停得掉；
# target 刚改过、旧进程还在用旧 target 时单靠 target 会漏杀，兜底再按脚本名匹配一次。
$relayTarget = "ws://127.0.0.1:8000"
$relayConfigPath = Join-Path $PSScriptRoot 'relay-config.json'
if (Test-Path $relayConfigPath) {
    try {
        # -Encoding UTF8：PS 5.1 默认按 ANSI 读，无 BOM 的 UTF-8 中文注释会乱码解析失败。
        $loaded = Get-Content $relayConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $loaded.target -and [string]$loaded.target) { $relayTarget = [string]$loaded.target }
    } catch {
        Write-Host ("relay-config: " + $relayConfigPath + " 解析失败，用内置默认 target (" + $_.Exception.Message + ")")
    }
}
$relays = Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -like "*usb_relay.py*--target*$relayTarget*" }
if (-not $relays) {
    $relays = Get-CimInstance Win32_Process |
        Where-Object { $_.CommandLine -like '*usb_relay.py*' }
}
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
