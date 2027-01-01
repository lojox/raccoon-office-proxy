@echo off
rem 1) Ensure proxy is running via Scheduled Task (start.cmd resolves skill root itself)
set "DIR=%~dp0"
call "%DIR%start.cmd"
rem 2) Open official Raccoon desktop app for login / account switch.
rem    Wildcard launch keeps this file pure ASCII; the exe name contains CJK chars.
for %%F in ("C:\Program Files\@raccoonoffice-desktop\*.exe") do (
  start "" "%%~fF"
  goto :opened
)
echo Raccoon desktop app not found under C:\Program Files\@raccoonoffice-desktop\
goto :eof
:opened
echo Opened Raccoon desktop app. Proxy will read the new auth.json automatically after login.
