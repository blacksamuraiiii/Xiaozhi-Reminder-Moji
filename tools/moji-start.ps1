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

# 1. Hub (WSL): 起停逻辑集中在 moji-hub.ps1（单一真源），这里只调用。
& (Join-Path $PSScriptRoot 'moji-hub.ps1') start

# 2. Relay (Windows): idempotent, same trick as the gadget project's relay_start.ps1.
# 启动参数从 tools/relay-config.json 读（面板写）；文件缺失或解析失败用内置默认
# （与原来硬编码一致：target ws://127.0.0.1:8000、vid 0x303A、pid 0x1001、
# path /gadget、log-level INFO），改参数不用改脚本，保存后重启 relay 生效。
$relayCfg = @{
    port = ""; vid = "0x303A"; pid = "0x1001"; target = "ws://127.0.0.1:8000";
    path = "/gadget"; device_id = ""; sub = ""; log_level = "INFO"; log_file = ""
}
$relayConfigPath = Join-Path $PSScriptRoot 'relay-config.json'
if (Test-Path $relayConfigPath) {
    try {
        # -Encoding UTF8 必须显式给：PS 5.1 的 Get-Content 默认按系统 ANSI 解码，
        # 无 BOM 的 UTF-8 中文注释会乱码，ConvertFrom-Json 直接抛错、参数全部回默认。
        $loaded = Get-Content $relayConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($k in @("port","vid","pid","target","path","device_id","sub","log_level","log_file")) {
            if ($null -ne $loaded.$k) { $relayCfg[$k] = [string]$loaded.$k }
        }
    } catch {
        Write-Host ("relay-config: " + $relayConfigPath + " 解析失败，用内置默认 (" + $_.Exception.Message + ")")
    }
}
# Log naming: per-launch timestamp under logs/ (no more numbered generations).
# 面板若配了 log_file 就用它，否则用本次启动的时间戳文件。
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$relayLog = if ($relayCfg.log_file) { $relayCfg.log_file } else { Join-Path $logsDir "relay-$stamp.log" }
# “已在运行”判断：先按配置的 target 匹配；target 刚改过、旧进程还在用旧 target 时
# 单靠 target 会漏判，再按脚本名兜底一次，避免重复起两个 relay。
$running = Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -like "*usb_relay.py*--target*$($relayCfg.target)*" }
if (-not $running) {
    $running = Get-CimInstance Win32_Process |
        Where-Object { $_.CommandLine -like '*usb_relay.py*' }
}
if ($running) {
    Write-Host ("relay: already up (pid " + (($running | ForEach-Object ProcessId) -join ',') + ")")
    Write-Host "relay: note: if you changed relay params, restart the relay to apply them"
} else {
    $relayArgs = @(
        $relayScript, '--target', $relayCfg.target,
        '--vid', $relayCfg.vid, '--pid', $relayCfg.pid,
        '--path', $relayCfg.path, '--log-level', $relayCfg.log_level,
        '--log-file', $relayLog
    )
    if ($relayCfg.port) { $relayArgs += @('--port', $relayCfg.port) }
    if ($relayCfg.device_id) { $relayArgs += @('--device-id', $relayCfg.device_id) }
    if ($relayCfg.sub) { $relayArgs += @('--sub', $relayCfg.sub) }
    $proc = Start-Process -FilePath $relayPy -WindowStyle Hidden -PassThru -ArgumentList $relayArgs
    # pythonw has no console: a start-up failure otherwise looks like success.
    Start-Sleep -Seconds 2
    if (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) {
        Write-Host ("relay: started (pid " + $proc.Id + "); hunts the board by VID:PID, re-announces every 5 s")
    } else {
        Write-Host ("relay: FAILED to start - see " + $relayLog + " (or run it in a console for the traceback)")
    }
}

Write-Host 'done: board link self-heals - hello -> dial -> registered.'
