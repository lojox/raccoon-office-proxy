@echo off
rem Stop raccoon-office-proxy using state\server.pid (root is skill root in scripts/ layout).
setlocal
set "DIR=%~dp0"
set "ROOT=%DIR%"
if not exist "%DIR%config.json" for %%I in ("%DIR%..") do set "ROOT=%%~fI\"
set "PIDFILE=%ROOT%state\server.pid"
if not exist "%PIDFILE%" (
  echo raccoon-office-proxy is not running ^(no pid file^).
  exit /b 0
)
for /f "usebackq tokens=1" %%p in ("%PIDFILE%") do taskkill /F /PID %%p >nul 2>&1
del /q "%PIDFILE%" >nul 2>&1
echo raccoon-office-proxy stopped.
endlocal
