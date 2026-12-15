param(
  [string]$TaskName = 'WorkBuddy-DailyCheckin'
)
# Removes the scheduled task created by install-task.ps1.
$ErrorActionPreference = 'Stop'
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
Write-Output ('Scheduled task removed: ' + $TaskName)
