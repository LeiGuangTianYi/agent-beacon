@echo off
setlocal
net session >nul 2>&1
if not "%errorlevel%"=="0" (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-autostart.ps1" -Disable
if errorlevel 1 (
  echo.
  echo Could not remove the autostart entry. See the message above.
  pause
  exit /b 1
)
echo.
echo Agent Beacon will no longer start at Windows sign-in.
echo If the tray is running now, use stop-beacon.cmd to stop it and the monitoring service.
echo.
pause
endlocal
