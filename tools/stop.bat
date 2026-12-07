@echo off
chcp 936 >nul
title Xiaozhi Reminder Moji - 停止
rem 双击入口：停 relay（释放 COM 口）与中台（wsl 宿主 + python）
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0moji-stop.ps1"
echo.
pause
