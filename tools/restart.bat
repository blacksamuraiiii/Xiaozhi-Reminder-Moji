@echo off
chcp 936 >nul
title Xiaozhi Reminder Moji - 重启
rem 双击入口：先停（relay -> wsl 宿主 -> python）再起，板子 14 秒内自动爬回链路
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0moji-stop.ps1"
timeout /t 3 /nobreak >nul
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0moji-start.ps1"
echo.
pause
