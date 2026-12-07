@echo off
chcp 936 >nul
title Xiaozhi Reminder Moji - 启动
rem 双击入口：启动中台(WSL hub) + USB relay(Windows)，幂等可重复执行
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0moji-start.ps1"
echo.
pause
