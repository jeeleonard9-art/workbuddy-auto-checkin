param(
  [string]$Time = '11:59',
  [string]$TaskName = 'WorkBuddy-DailyCheckin'
)
# Registers a daily Windows scheduled task that runs the check-in silently in
# the background without any console window. Run from an ordinary PowerShell.
$ErrorActionPreference = 'Stop'

$runner = Join-Path $PSScriptRoot 'daily-checkin.ps1'
if (-not (Test-Path -LiteralPath $runner)) { throw ('runner not found: ' + $runner) }

$argList = '--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '"'
$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\conhost.exe' -Argument $argList
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'WorkBuddy daily check-in in hidden background (workbuddy-auto-checkin skill)' -Force | Out-Null
Write-Output ('Scheduled task registered: ' + $TaskName + ' (daily at ' + $Time + ')')
