@echo off
chcp 936 >nul
title Xiaozhi Reminder Moji - 重启
rem 双击入口：停 → 等 8000 端口真正释放 → 起（ps1 是实现）
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0moji-restart.ps1"
echo.
pause
