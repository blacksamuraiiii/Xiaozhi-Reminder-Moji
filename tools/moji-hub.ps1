# Hub-only 起停：只管 WSL 里的 xiaozhi-server（端口 8000），不碰 USB relay。
# 单一真源：项目根 tools\moji-start.ps1、moji-stop.ps1 与 server\tools\*.bat 都调这里。
#   powershell -File moji-hub.ps1 start|stop|restart
param(
    [ValidateSet('start','stop','restart')]
    [string]$Action = 'start'
)

$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot

# moji-start-hub.sh 由隐藏的 wsl.exe 前台承载：wsl.exe 进程本身就是服务句柄。
# bash 需要 WSL 路径；wsl.exe 不翻译 Windows 路径，必须显式转换。
$hubShWin = Join-Path $here 'moji-start-hub.sh'
$hubSh = '/mnt/' + $hubShWin.Substring(0, 1).ToLower() + $hubShWin.Substring(2).Replace('\', '/')

function Test-HubUp {
    $r = wsl.exe -e bash -lc "ss -tln | grep -q ':8000 ' && echo up || echo down"
    return [bool]($r -match 'up')
}

function Start-Hub {
    if (Test-HubUp) {
        Write-Host 'hub: already up (port 8000)'
        return
    }
    Start-Process -FilePath 'wsl.exe' -WindowStyle Hidden -ArgumentList @('-e', 'bash', $hubSh)
    # 必须等 wsl.exe 站稳再让 PowerShell 退出：interop 会话一断，尚未初始化的
    # wsl.exe 会被带走，hub 静默不起（实测单次调用 start 时必踩）。
    Start-Sleep -Seconds 3
    Write-Host 'hub: starting (models load ~40 s; watch logs\hub-*.log)'
}

function Stop-Hub {
    # 1) 杀承载 hub 的 wsl.exe（命令行里带 moji-start-hub.sh）
    $hosts = Get-CimInstance Win32_Process |
        Where-Object { $_.Name -eq 'wsl.exe' -and $_.CommandLine -like '*moji-start-hub.sh*' }
    if ($hosts) {
        $hosts | ForEach-Object {
            Write-Host ('hub host: killing pid ' + $_.ProcessId)
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
    } else {
        Write-Host 'hub host: not running'
    }

    # 2) 兜底杀 WSL 内残留的 hub python。venv 里 bin/python 与 bin/python3 都可能出现，
    #    所以用 python3? 覆盖两者（旧版只写 python，python3 起的进程杀不掉）。
    $r = wsl.exe -e bash -lc "pkill -f 'xiaozhi-server/bin/pytho[n]3* app\.py' && echo stopped || echo idle"
    if ($r -match 'stopped') { Write-Host 'hub: stopped' } else { Write-Host 'hub: not running' }
}

function Wait-HubDown([int]$TimeoutSec = 20) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-HubUp)) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

switch ($Action) {
    'start'   { Start-Hub }
    'stop'    { Stop-Hub }
    'restart' {
        Stop-Hub
        if (-not (Wait-HubDown 20)) {
            Write-Host 'warning: port 8000 still listening 20 s after stop; starting anyway'
        }
        Start-Hub
    }
}
