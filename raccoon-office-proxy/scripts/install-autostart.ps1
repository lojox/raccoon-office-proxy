# install-autostart.ps1
# 为当前用户注册登录自启计划任务 raccoon-office-proxy（无需管理员权限）。
# 任务动作：使用本机 node.exe 运行 scripts\server.mjs（工作目录=技能根目录，config.json / logs / state 在根目录）。
# 卸载：执行 uninstall-autostart.ps1

$ErrorActionPreference = 'Stop'
$taskName = 'raccoon-office-proxy'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
# 布局兼容：config.json 与脚本同目录时根目录=脚本目录，否则根目录=上一层（scripts/ 布局）
$root = if (Test-Path (Join-Path $scriptDir 'config.json')) { $scriptDir } else { Split-Path -Parent $scriptDir }
$server = Join-Path $scriptDir 'server.mjs'
if (-not (Test-Path $server)) { throw "未找到 $server" }
$relServer = 'server.mjs'
if ($scriptDir -ne $root) { $relServer = 'scripts\server.mjs' }

# 选择稳定的 node.exe：优先 C:\nodejs\node.exe，其次 WorkBuddy 自带 node，再次 PATH 中的 node
$candidates = @(
  'C:\nodejs\node.exe',
  (Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions\22.22.2-6\node.exe')
)
$nodeExe = $null
foreach ($c in $candidates) { if (Test-Path $c) { $nodeExe = $c; break } }
if (-not $nodeExe) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe) { throw '找不到 node.exe，请先安装 Node.js 或在脚本里写死路径' }

$userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $nodeExe -Argument $relServer -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Raccoon Office -> WorkBuddy local OpenAI proxy (127.0.0.1:18770)' -Force | Out-Null
Write-Output "已注册计划任务 $taskName"
Write-Output "  用户: $userId"
Write-Output "  命令: `"$nodeExe`" $relServer  (cwd: $root)"
Write-Output "  说明: 登录后自动启动；当前会话可用 start.cmd 立即启动，无需重启。"
