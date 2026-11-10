@echo off
rem DIT Ingest - Windows launcher (double-click). Runs start-win.ps1 with a per-process execution policy.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-win.ps1"
if errorlevel 1 pause
