' Xiaozhi Reminder Moji - logon autostart (hidden launcher)
' server-enable.bat copies this into the user's Startup folder; wscript runs
' it hidden at logon, so no console ever flashes. Zero elevation needed.
Set sh = CreateObject("WScript.Shell")
ps = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
sh.Run """" & ps & """ -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\Users\black_samurai\Documents\code\Project\202612Xiaozhi-Reminder-Moji\tools\moji-start.ps1", 0, False
