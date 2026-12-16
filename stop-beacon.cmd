@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-beacon.ps1"
if errorlevel 1 pause
endlocal
