param(
  [string]$TaskName = 'WorkBuddy-DailyCheckin'
)
# Removes the scheduled task created by install-task.ps1.
$ErrorActionPreference = 'Stop'
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $existing) {
  Write-Output ('Scheduled task not found: ' + $TaskName)
  exit 0
}
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
Write-Output ('Scheduled task removed: ' + $TaskName)
