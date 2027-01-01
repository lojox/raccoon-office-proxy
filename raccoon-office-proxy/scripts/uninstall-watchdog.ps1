# uninstall-watchdog.ps1
# Removes the scheduled task "raccoon-office-proxy-watchdog" (keeps the proxy task,
# the proxy files and the WorkBuddy model entries untouched).

$ErrorActionPreference = 'Continue'
$taskName = 'raccoon-office-proxy-watchdog'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Output "Removed scheduled task $taskName"
} else {
  Write-Output "Scheduled task $taskName not found, nothing to remove"
}
