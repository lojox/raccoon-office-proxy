# uninstall-autostart.ps1
# 删除登录自启计划任务 raccoon-office-proxy（不删除代理文件与 WorkBuddy 模型登记）。
$ErrorActionPreference = 'Continue'
$taskName = 'raccoon-office-proxy'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Output "已删除计划任务 $taskName"
} else {
  Write-Output "计划任务 $taskName 不存在，无需删除"
}
