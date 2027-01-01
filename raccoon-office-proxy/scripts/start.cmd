@echo off
rem Start raccoon-office-proxy persistently via Scheduled Task (survives shell/session cleanup).
rem Layout: works both for scripts/ layout (config.json at skill root) and flat layout (same dir).
setlocal
set "DIR=%~dp0"
set "ROOT=%DIR%"
if not exist "%DIR%config.json" for %%I in ("%DIR%..") do set "ROOT=%%~fI\"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "if (-not (Get-ScheduledTask -TaskName 'raccoon-office-proxy' -ErrorAction SilentlyContinue)) { & '%DIR%install-autostart.ps1' } ; Start-ScheduledTask -TaskName 'raccoon-office-proxy'" >nul 2>&1
if errorlevel 1 (
  echo Scheduled task start failed; falling back to direct node launch.
  cd /d "%ROOT%"
  start "raccoon-office-proxy" /B cmd /c "cd /d "%ROOT%" && node scripts\server.mjs >> logs\stdout.log 2>&1"
)
ping -n 3 127.0.0.1 >nul
curl -s -m 3 http://127.0.0.1:18770/healthz
echo.
endlocal
