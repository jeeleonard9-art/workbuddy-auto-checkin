param(
  [int]$ReadyTimeoutSec = 180,
  [int]$ScriptTimeoutSec = 210,
  [switch]$IsolatedTest,
  [int]$ProbeSeconds = 12
)

# Silent background runner for the WorkBuddy daily check-in.
# - If a WorkBuddy client is already running: reuse it and NEVER kill it.
# - Otherwise: start WorkBuddy-app.exe on a dedicated invisible Windows desktop
#   (no window popup, no focus / mouse stealing), wait for the wbipc broker,
#   run scripts/auto-run.js, then terminate the temporary process tree.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$runnerDir  = $PSScriptRoot
$skillDir   = Split-Path -Parent $runnerDir
$scriptsDir = Join-Path $skillDir 'scripts'
$logsDir    = Join-Path $skillDir 'logs'
$reportDir  = Join-Path $logsDir 'reports'
New-Item -ItemType Directory -Force -Path $reportDir | Out-Null
$logFile = Join-Path $runnerDir 'runner.log'

function Log([string]$msg) {
  $line = '[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $msg
  try { Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 } catch {}
}

function Rotate-Log {
  try {
    if ((Test-Path -LiteralPath $logFile) -and ((Get-Item -LiteralPath $logFile).Length -gt 1MB)) {
      $bak = $logFile + '.1'
      if (Test-Path -LiteralPath $bak) { Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue }
      Move-Item -LiteralPath $logFile -Destination $bak -Force
    }
  } catch {}
}

function Get-VersionKey([string]$name) {
  if ($name -match '(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?') {
    $parts = @(
      [int]$Matches[1],
      $(if ($Matches[2]) { [int]$Matches[2] } else { 0 }),
      $(if ($Matches[3]) { [int]$Matches[3] } else { 0 }),
      $(if ($Matches[4]) { [int]$Matches[4] } else { 0 })
    )
    return [version]('{0}.{1}.{2}.{3}' -f $parts)
  }
  return [version]'0.0.0.0'
}

function Resolve-Node {
  $root = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
  if (Test-Path -LiteralPath $root) {
    $cand = Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
      Sort-Object { Get-VersionKey $_.Name } -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' } |
      Where-Object { Test-Path -LiteralPath $_ } |
      Select-Object -First 1
    if ($cand) { return $cand }
  }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw 'node.exe not found'
}

function Get-ProcessTree([int]$rootPid) {
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $children = @{}
  foreach ($p in $all) {
    $ppid = [int]$p.ParentProcessId
    if (-not $children.ContainsKey($ppid)) { $children[$ppid] = New-Object System.Collections.ArrayList }
    [void]$children[$ppid].Add([int]$p.ProcessId)
  }
  $ordered = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($rootPid)
  while ($queue.Count -gt 0) {
    $cur = [int]$queue.Dequeue()
    if ($children.ContainsKey($cur)) {
      foreach ($cid in $children[$cur]) {
        [void]$ordered.Add([int]$cid)
        $queue.Enqueue([int]$cid)
      }
    }
  }
  return $ordered
}

function Stop-ProcessTree([int]$rootPid) {
  for ($round = 0; $round -lt 2; $round++) {
    $tree = @(Get-ProcessTree -rootPid $rootPid)
    for ($i = $tree.Count - 1; $i -ge 0; $i--) {
      try { Stop-Process -Id $tree[$i] -Force -ErrorAction SilentlyContinue } catch {}
    }
    try { Stop-Process -Id $rootPid -Force -ErrorAction SilentlyContinue } catch {}
    Start-Sleep -Milliseconds 900
  }
  $left = @(Get-ProcessTree -rootPid $rootPid)
  return $left.Count
}

$csharp = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public class WbHiddenLauncher
{
    const uint GENERIC_ALL = 0x10000000;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const int STARTF_USESHOWWINDOW = 0x00000001;
    const short SW_HIDE = 0;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktop(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode, int dwFlags, uint dwDesiredAccess, IntPtr lpsa);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hObject, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    public IntPtr DesktopHandle;
    public IntPtr ProcessHandle;
    public int Pid;
    public string DesktopName;

    public bool WaitExit(int ms) { return WaitForSingleObject(ProcessHandle, (uint)ms) == 0; }
    public int ExitCode { get { uint c = 0; GetExitCodeProcess(ProcessHandle, out c); return (int)c; } }

    public static WbHiddenLauncher Launch(string exePath, string arguments, string workDir)
    {
        string name = "WB_Checkin_" + Guid.NewGuid().ToString("N").Substring(0, 10);
        IntPtr hd = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
        if (hd == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateDesktop failed");
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.lpDesktop = Marshal.StringToHGlobalUni("WinSta0\\" + name);
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE;
        StringBuilder cmd = new StringBuilder();
        cmd.Append('"').Append(exePath).Append('"');
        if (!string.IsNullOrEmpty(arguments)) cmd.Append(' ').Append(arguments);
        PROCESS_INFORMATION pi;
        bool ok = CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, workDir, ref si, out pi);
        Marshal.FreeHGlobal(si.lpDesktop);
        if (!ok)
        {
            int err = Marshal.GetLastWin32Error();
            CloseDesktop(hd);
            throw new Win32Exception(err, "CreateProcess failed");
        }
        CloseHandle(pi.hThread);
        WbHiddenLauncher l = new WbHiddenLauncher();
        l.DesktopHandle = hd;
        l.ProcessHandle = pi.hProcess;
        l.Pid = pi.dwProcessId;
        l.DesktopName = name;
        return l;
    }

    public void CloseProcessHandleOnly()
    {
        if (ProcessHandle != IntPtr.Zero) { CloseHandle(ProcessHandle); ProcessHandle = IntPtr.Zero; }
    }

    public void CloseDesktopOnly()
    {
        if (DesktopHandle != IntPtr.Zero) { CloseDesktop(DesktopHandle); DesktopHandle = IntPtr.Zero; }
    }
}
'@

Rotate-Log
Log ('=== run start IsolatedTest=' + [bool]$IsolatedTest + ' ===')

$launched = $null
$reuse = $false
$isolatedRoot = $null
$envBackup = @{}
$scriptExit = 1
$reportPath = $null
$startedAt = Get-Date

try {
  Add-Type -TypeDefinition $csharp -Language CSharp | Out-Null

  $node = Resolve-Node
  $autoRun = Join-Path $scriptsDir 'auto-run.js'
  if (-not (Test-Path -LiteralPath $autoRun)) { throw ('auto-run.js missing: ' + $autoRun) }

  if ($IsolatedTest) {
    $isolatedRoot = Join-Path $env:TEMP ('wb-checkin-test-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $cfg = Join-Path $isolatedRoot 'config'
    $ud  = Join-Path $isolatedRoot 'userdata'
    New-Item -ItemType Directory -Force -Path $cfg, $ud | Out-Null
    foreach ($k in @('WORKBUDDY_CONFIG_DIR', 'WORKBUDDY_USER_DATA_DIR')) { $envBackup[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
    $env:WORKBUDDY_CONFIG_DIR = $cfg
    $env:WORKBUDDY_USER_DATA_DIR = $ud
    Log ('isolated dirs: ' + $isolatedRoot)
  }

  $existing = @(Get-Process -Name 'WorkBuddy-app' -ErrorAction SilentlyContinue)
  if ($existing.Count -gt 0 -and -not $IsolatedTest) {
    $reuse = $true
    Log ('existing WorkBuddy client detected (processes=' + $existing.Count + '); reusing, will not terminate user session')
  }
  else {
    $versionsDir = Join-Path $env:LOCALAPPDATA 'Programs\WorkBuddy\versions'
    $appExe = $null
    if (Test-Path -LiteralPath $versionsDir) {
      $cand = Get-ChildItem -LiteralPath $versionsDir -Directory -ErrorAction SilentlyContinue |
        Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'WorkBuddy-app.exe') } |
        Sort-Object { Get-VersionKey $_.Name } -Descending | Select-Object -First 1
      if ($cand) { $appExe = Join-Path $cand.FullName 'WorkBuddy-app.exe' }
    }
    if (-not $appExe) { throw ('WorkBuddy-app.exe not found under ' + $versionsDir) }

    if (-not $IsolatedTest) {
      $epFile = Join-Path $env:USERPROFILE '.workbuddy\wbipc\endpoint.json'
      if (Test-Path -LiteralPath $epFile) { Remove-Item -LiteralPath $epFile -Force -ErrorAction SilentlyContinue }
    }

    $launchArgs = ''
    if ($IsolatedTest) { $launchArgs = '--user-data-dir="' + (Join-Path $isolatedRoot 'userdata') + '"' }
    $launched = [WbHiddenLauncher]::Launch($appExe, $launchArgs, (Split-Path -Parent $appExe))
    Log ('launched hidden instance pid=' + $launched.Pid + ' desktop=' + $launched.DesktopName + ' exe=' + $appExe + ' args=' + $launchArgs)

    if ($IsolatedTest -and $ProbeSeconds -gt 0) {
      $exited = $launched.WaitExit($ProbeSeconds * 1000)
      $tree = @(Get-ProcessTree -rootPid $launched.Pid)
      $alive = 0
      foreach ($procId in $tree) { if (Get-Process -Id $procId -ErrorAction SilentlyContinue) { $alive++ } }
      Log ('probe after ' + $ProbeSeconds + 's: exited=' + $exited + ' exitCode=' + $(if ($exited) { $launched.ExitCode } else { 'running' }) + ' descendants=' + $tree.Count + ' aliveDescendants=' + $alive)
      return
    }
  }

  if (-not $IsolatedTest) {
    # Reuse still waits briefly: the desktop client may be running before wbipc is ready.
    $env:WBIPC_WAIT_MS = if ($reuse) { '30000' } else { [string]([int]$ReadyTimeoutSec * 1000) }
    $outFile = [IO.Path]::GetTempFileName()
    $errFile = [IO.Path]::GetTempFileName()
    try {
      $p = Start-Process -FilePath $node -ArgumentList ('"' + $autoRun + '"') -WorkingDirectory $skillDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
      $null = $p.Handle
      $timedOut = -not $p.WaitForExit(($ScriptTimeoutSec + 15) * 1000)
      if ($timedOut) { try { $p.Kill() } catch {} }
      $p.WaitForExit()
      $p.Refresh()
      if ($timedOut) { $scriptExit = 124 }
      elseif ($null -eq $p.ExitCode) { $scriptExit = 1 }
      else { $scriptExit = [int]$p.ExitCode }
      $stdout = [IO.File]::ReadAllText($outFile, [Text.Encoding]::UTF8)
      $stderr = [IO.File]::ReadAllText($errFile, [Text.Encoding]::UTF8)
    }
    finally {
      Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }

    $mode = if ($reuse) { 'reuse-existing-client' } else { 'hidden-temp-instance' }
    $elapsed = [int]((Get-Date) - $startedAt).TotalMilliseconds
    if ($stderr.Trim().Length -gt 0) { Log ('stderr: ' + ($stderr -replace '\r?\n', ' | ')) }
    Log ('check-in script exit=' + $scriptExit + ' mode=' + $mode + ' elapsedMs=' + $elapsed)

    $md = $stdout.TrimEnd()
    if ($scriptExit -ne 0) {
      if ($md.Length -gt 0) { $md += "`n`n" }
      $md += '## Runner failure details' + "`n`n" + '- exitCode: ' + $scriptExit + "`n" + '- stderr: ' + ($stderr.Trim() -replace '\r?\n', ' ') + "`n"
    }
    $md += "`n`n<!-- runner mode=" + $mode + ' exitCode=' + $scriptExit + ' elapsedMs=' + $elapsed + ' at=' + (Get-Date).ToString('o') + " -->`n"

    $reportPath = Join-Path $reportDir ('daily-' + (Get-Date -Format 'yyyy-MM-dd') + '.md')
    [IO.File]::WriteAllText($reportPath, $md, (New-Object System.Text.UTF8Encoding($false)))
    Log ('report written: ' + $reportPath)
  }
}
catch {
  Log ('ERROR: ' + $_.Exception.Message)
  $scriptExit = 1
}
finally {
  if ($launched) {
    try {
      $left = Stop-ProcessTree -rootPid $launched.Pid
      Log ('hidden instance terminated pid=' + $launched.Pid + ' remainingTree=' + $left)
      $launched.CloseProcessHandleOnly()
      $launched.CloseDesktopOnly()
    }
    catch { Log ('cleanup error: ' + $_.Exception.Message) }
    if (-not $IsolatedTest) {
      Start-Sleep -Milliseconds 500
      $epFile = Join-Path $env:USERPROFILE '.workbuddy\wbipc\endpoint.json'
      if (Test-Path -LiteralPath $epFile) { Remove-Item -LiteralPath $epFile -Force -ErrorAction SilentlyContinue }
    }
  }
  if ($IsolatedTest) {
    foreach ($k in $envBackup.Keys) {
      if ($null -eq $envBackup[$k]) { Remove-Item ('Env:' + $k) -ErrorAction SilentlyContinue } else { Set-Item ('Env:' + $k) $envBackup[$k] }
    }
    if ($isolatedRoot -and (Test-Path -LiteralPath $isolatedRoot) -and -not $env:WB_KEEP_ISOLATED_TEST) {
      Start-Sleep -Milliseconds 500
      Remove-Item -LiteralPath $isolatedRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Log ('=== run end exit=' + $scriptExit + ' ===')
}

if ($IsolatedTest) { exit 0 } else { exit $scriptExit }
