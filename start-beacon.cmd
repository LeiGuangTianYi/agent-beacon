@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-server.ps1" -Open
if errorlevel 1 (
  pause
  exit /b 1
)
if exist "%~dp0AgentBeaconTray.exe" start "" "%~dp0AgentBeaconTray.exe"
endlocal
