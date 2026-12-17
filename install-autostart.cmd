@echo off
setlocal
net session >nul 2>&1
if not "%errorlevel%"=="0" (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-autostart.ps1" -Restart
if errorlevel 1 (
  echo.
  echo Could not enable autostart. See the message above.
  pause
  exit /b 1
)
echo.
echo Agent Beacon will start at Windows sign-in with the privileges needed to read elevated agents (such as Doubao).
echo The tray is running now and starts the monitoring service automatically.
echo.
pause
endlocal
