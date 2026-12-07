@echo off
chcp 936 >nul
title Xiaozhi Reminder Moji - 开机自启 开
rem 双击入口：把隐藏启动器装进 Startup 文件夹（零提权），并立即起一轮链路
copy /Y "%~dp0moji-autostart.vbs" "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\XiaozhiReminderMoji.vbs" >nul
if errorlevel 1 (
  echo.
  echo 安装失败：请检查 Startup 文件夹路径是否可写。
  pause
  exit /b 1
)
echo.
echo 自启已开启：登录本机即自动拉起整条链（Startup 文件夹，零提权）。
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0moji-start.ps1"
echo.
pause
