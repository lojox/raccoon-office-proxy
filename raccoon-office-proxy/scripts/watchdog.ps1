# watchdog.ps1
# Liveness watchdog for the local Raccoon proxy.
# Probes http://127.0.0.1:18770/healthz; if unreachable, (re)starts the
# scheduled task "raccoon-office-proxy". Run every 2 minutes by the task
# "raccoon-office-proxy-watchdog"; can also be run by hand.
# Exit code: 0 = healthy or recovered; 1 = recovery failed (see logs\watchdog.log)
# NOTE: keep this file ASCII-only - Windows PowerShell 5.1 reads .ps1 as ANSI.

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = if (Test-Path (Join-Path $scriptDir 'config.json')) { $scriptDir } else { Split-Path -Parent $scriptDir }
$port = 18770
$taskName = 'raccoon-office-proxy'
$nodeExe = 'C:\nodejs\node.exe'
if (-not (Test-Path $nodeExe)) { $nodeExe = 'node' }

$logDir = Join-Path $root 'logs'
$logFile = Join-Path $logDir 'watchdog.log'
$stateDir = Join-Path $root 'state'
$pidFile = Join-Path $stateDir 'server.pid'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Log([string]$msg) {
  $line = "{0} {1}" -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz'), $msg
  try { Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 } catch { }
}

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/healthz" -TimeoutSec 4 -UseBasicParsing
    if ($r.StatusCode -eq 200 -and $r.Content -match '"ok"\s*:\s*true') { return $true }
  } catch { }
  return $false
}

if (Test-Health) { exit 0 }

Log "healthz DOWN on 127.0.0.1:$port -> recovery start"

# 1) Task says Running but the port is dead => stale process. Stop it before restarting.
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task -and $task.State -eq 'Running') {
  Log "task state=Running but healthz failed -> Stop-ScheduledTask"
  try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch { }
  Start-Sleep -Seconds 2
}

# 2) If the pid file points at a live server.mjs process, clean it up by PID.
if (Test-Path $pidFile) {
  $spid = ((Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) + '').Trim()
  if ($spid -match '^\d+$') {
    $p = Get-Process -Id ([int]$spid) -ErrorAction SilentlyContinue
    if ($p) {
      $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$spid" -ErrorAction SilentlyContinue).CommandLine
      if ($cmd -and $cmd -match 'server\.mjs') {
        Log "killing stale proxy pid=$spid"
        Stop-Process -Id ([int]$spid) -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
      }
    }
  }
}

# 3) Start the scheduled task (preferred); fall back to a direct node launch.
if ($task) {
  try { Start-ScheduledTask -TaskName $taskName } catch { Log "Start-ScheduledTask failed: $($_.Exception.Message)" }
} else {
  Log "task not found -> direct node launch"
  try {
    Start-Process -FilePath $nodeExe -ArgumentList 'scripts\server.mjs' -WorkingDirectory $root -WindowStyle Hidden
  } catch { Log "direct launch failed: $($_.Exception.Message)" }
}

# 4) Wait up to 25s for the proxy to answer.
for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Seconds 1
  if (Test-Health) { Log "recovered: healthz ok"; exit 0 }
}

Log "recovery attempt finished but healthz still failing"
exit 1
