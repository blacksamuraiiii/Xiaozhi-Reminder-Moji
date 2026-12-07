# Start the xiaozhi reminder board's whole chain: hub (WSL) + USB relay (Windows).
# Idempotent: safe to run any time; prints what is already up.
#   powershell -File moji-start.ps1          (or right-click Run with PowerShell)
#   stop with moji-stop.ps1
$ErrorActionPreference = 'Stop'

$repoRoot    = Split-Path $PSScriptRoot -Parent
$logsDir     = Join-Path $repoRoot 'logs'
$relayPy     = 'C:\Users\black_samurai\miniconda3\envs\gadget-relay\pythonw.exe'
$relayScript = Join-Path $PSScriptRoot 'usb_relay.py'

# logs/ is gitignored and absent in a fresh clone; pythonw dies silently without it,
# while this script used to print "relay: started" anyway (review M5).
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

# 1. Hub (WSL): a hidden wsl.exe process hosts the hub in the foreground via
#    the helper script - no daemonize tricks, the wsl.exe IS the service handle.
#    bash needs a WSL path; wsl.exe does not translate a Windows path handed to
#    `bash <file>` (the hub then exits silently with no log). Convert explicitly.
$hubShWin = Join-Path $PSScriptRoot 'moji-start-hub.sh'
$hubSh = '/mnt/' + $hubShWin.Substring(0, 1).ToLower() + $hubShWin.Substring(2).Replace('\', '/')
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
$relayLog = Join-Path $logsDir "relay-$stamp.log"
$running = Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -like '*usb_relay.py*--target*ws://127.0.0.1:8000*' }
if ($running) {
    Write-Host ("relay: already up (pid " + (($running | ForEach-Object ProcessId) -join ',') + ")")
} else {
    $proc = Start-Process -FilePath $relayPy -WindowStyle Hidden -PassThru -ArgumentList @(
        $relayScript, '--target', 'ws://127.0.0.1:8000',
        '--vid', '0x303A', '--pid', '0x1001',
        '--log-file', $relayLog
    )
    # pythonw has no console: a start-up failure otherwise looks like success.
    Start-Sleep -Seconds 2
    if (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) {
        Write-Host ("relay: started (pid " + $proc.Id + "); hunts the board by VID:PID, re-announces every 5 s")
    } else {
        Write-Host ("relay: FAILED to start - see " + $relayLog + " (or run it in a console for the traceback)")
    }
}

Write-Host 'done: board link self-heals - hello -> dial -> registered.'
