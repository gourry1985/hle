@echo off
cd /d "%~dp0"
call npx tsx bench/scripts/report.ts
if errorlevel 1 (
  echo.
  echo Failed to refresh. See the messages above.
  pause
  exit /b 1
)
start "" "%~dp0bench\results\reader.html"
