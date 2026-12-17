@echo off
setlocal
net session >nul 2>&1
if not "%errorlevel%"=="0" (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-server.ps1" -Open
if errorlevel 1 (
  pause
  exit /b 1
)
if exist "%~dp0AgentBeaconTray.exe" start "" "%~dp0AgentBeaconTray.exe"
endlocal
