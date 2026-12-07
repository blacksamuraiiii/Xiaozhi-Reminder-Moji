@echo off
chcp 936 >nul
title Xiaozhi Reminder Moji - 开机自启 关
rem 双击入口：从 Startup 文件夹移除隐藏启动器（不影响当前正在运行的链路）
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\XiaozhiReminderMoji.vbs" >nul 2>&1
if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\XiaozhiReminderMoji.vbs" (
  echo.
  echo 移除失败：请手动删除 Startup 文件夹里的 XiaozhiReminderMoji.vbs
) else (
  echo.
  echo 自启已关闭：下次登录不再自动拉起。
)
echo.
echo 当前链路仍在运行，需要停止请执行 stop.bat
pause
