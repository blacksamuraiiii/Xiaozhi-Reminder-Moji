# Restart the chain: stop, wait for port 8000 to really go away, then start.
# The old fixed 3 s sleep raced the hub's shutdown: start saw the dying hub still
# listening on 8000, printed "already up" and left the old hub running (review M7).
$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot

& (Join-Path $here 'moji-stop.ps1')

$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
    $up = wsl.exe -e bash -lc "ss -tln | grep -q ':8000 ' && echo up || echo down"
    if ($up -notmatch 'up') { break }
    Start-Sleep -Milliseconds 500
}
if ((Get-Date) -ge $deadline) {
    Write-Host 'warning: port 8000 still listening 20 s after stop; starting anyway'
}

& (Join-Path $here 'moji-start.ps1')
