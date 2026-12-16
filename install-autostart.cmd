@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-autostart.ps1"
if errorlevel 1 (
  echo.
  echo Could not enable autostart. See the message above.
  pause
  exit /b 1
)
if not exist "%~dp0AgentBeaconTray.exe" (
  echo AgentBeaconTray.exe not found in this folder.
  pause
  exit /b 1
)
start "" "%~dp0AgentBeaconTray.exe"
echo.
echo Agent Beacon will start at Windows sign-in and keep running in the notification area.
echo The tray starts the monitoring service automatically when needed.
echo.
pause
endlocal
