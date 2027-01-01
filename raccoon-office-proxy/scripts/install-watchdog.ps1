# install-watchdog.ps1
# Registers the per-2-minute watchdog task "raccoon-office-proxy-watchdog" for the
# current user (no admin required). The task runs scripts\watchdog.ps1, which probes
# http://127.0.0.1:18770/healthz and restarts the proxy task when it is down.
# Remove with uninstall-watchdog.ps1
# NOTE: keep this file ASCII-only - Windows PowerShell 5.1 reads .ps1 as ANSI.

$ErrorActionPreference = 'Stop'
$taskName = 'raccoon-office-proxy-watchdog'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
# Layout compat: config.json next to the script => flat layout; otherwise scripts/ layout
$root = if (Test-Path (Join-Path $scriptDir 'config.json')) { $scriptDir } else { Split-Path -Parent $scriptDir }
$watchdog = Join-Path $scriptDir 'watchdog.ps1'
if (-not (Test-Path $watchdog)) { throw "watchdog.ps1 not found: $watchdog" }

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path $psExe)) { $psExe = 'powershell.exe' }

$userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$argLine = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watchdog`""

$action = New-ScheduledTaskAction -Execute $psExe -Argument $argLine -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 9999)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Raccoon Office proxy liveness watchdog (every 2 minutes)' -Force | Out-Null

Write-Output "Registered scheduled task $taskName"
Write-Output "  User:  $userId"
Write-Output "  Run:   `"$psExe`" -File `"$watchdog`"  (cwd: $root)"
Write-Output "  Every: 2 minutes, starts in ~1 minute, hidden window"
Write-Output "  Check: Get-ScheduledTaskInfo -TaskName '$taskName'"
Write-Output "  Log:   $root\logs\watchdog.log"
