# Optional Windows supervisor for the local public CVE source. With no arguments
# this script prints the task XML so it can be inspected offline.
[CmdletBinding(SupportsShouldProcess, DefaultParameterSetName = 'Definition')]
param(
    [Parameter(ParameterSetName = 'Definition')] [switch] $Register,
    [Parameter(Mandatory, ParameterSetName = 'Run')] [switch] $RunWatcher,
    [Parameter(Mandatory, ParameterSetName = 'Run')] [string] $NodePath
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$watcher = Join-Path $PSScriptRoot 'cve_sync_watch.js'
$taskName = 'Memz-CVE-Sync-Watch'

if ($RunWatcher) {
    if (-not $PSCmdlet.ShouldProcess($taskName, 'Run the local CVE watcher')) { return }
    if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw 'Registered Node executable is missing.' }
    $logDir = Join-Path $env:LOCALAPPDATA 'Memz'
    [void][IO.Directory]::CreateDirectory($logDir)
    $log = Join-Path $logDir 'cve-sync-watch.jsonl'
    $encoding = [Text.UTF8Encoding]::new($false)
    Set-Location -LiteralPath $repo

    # Windows PowerShell wraps native stderr as ErrorRecord objects. Keep the
    # exit status and log a bounded diagnostic without recording native payloads.
    function Write-WatchLog($message) {
        $ErrorActionPreference = 'Stop'
        $line = if ($message -is [Management.Automation.ErrorRecord]) {
            @{at = [DateTime]::UtcNow.ToString('o'); event = 'watch_stderr'} | ConvertTo-Json -Compress
        } else { [string]$message }
        if ([IO.File]::Exists($log) -and [IO.FileInfo]::new($log).Length -ge 4MB) {
            $previous = "$log.1"
            if ([IO.File]::Exists($previous)) {
                [IO.File]::Replace($log, $previous, [Management.Automation.Language.NullString]::Value)
            } else {
                [IO.File]::Move($log, $previous)
            }
        }
        [IO.File]::AppendAllText($log, $line + [Environment]::NewLine, $encoding)
    }
    $ErrorActionPreference = 'Continue'
    & $NodePath $watcher 2>&1 | ForEach-Object { Write-WatchLog $_ }
    exit $LASTEXITCODE
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -RunWatcher -NodePath "{1}"' -f $PSCommandPath, $node
$nextDaily = [DateTime]::Today.AddHours(8)
if ($nextDaily -le [DateTime]::Now) { $nextDaily = $nextDaily.AddDays(1) }
$daily = $nextDaily.ToString('yyyy-MM-ddTHH:mm:ss')
$xml = @"
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Keep the local Memz CVE Program database current.</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><UserId>$sid</UserId></LogonTrigger>
    <CalendarTrigger><StartBoundary>$daily</StartBoundary><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>
  </Triggers>
  <Principals><Principal id="User"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
  </Settings>
  <Actions Context="User"><Exec>
    <Command>$([Security.SecurityElement]::Escape($shell))</Command>
    <Arguments>$([Security.SecurityElement]::Escape($arguments))</Arguments>
    <WorkingDirectory>$([Security.SecurityElement]::Escape($repo))</WorkingDirectory>
  </Exec></Actions>
</Task>
"@
if (-not $Register -or -not $PSCmdlet.ShouldProcess($taskName, 'Create a scheduled task for the current user')) {
    return $xml
}
if (-not (Test-Path -LiteralPath $watcher -PathType Leaf)) { throw 'CVE watcher script is missing.' }
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
# TASK_CREATE (2) fails atomically for an existing name; logon type 3 uses
# the interactive account without storing a password.
$folder = $scheduler.GetFolder('\')
$task = $folder.RegisterTask($taskName, $xml, 2, $sid, $null, 3, $null)
$task.Path
