#requires -Version 5.1
<#
Registers AgentBeaconTray.exe as a Task Scheduler logon task for the current
Windows user, running with the highest privileges. The elevated tray and its
server can read windows of agents (for example Doubao) that also run elevated.
Any legacy HKCU Run entry is removed so a medium-integrity tray cannot race
with the elevated one at sign-in.

The tray executable's integrity label is also set to High. DSH workspaces are
often Low integrity; if the executable keeps an inherited Low label, or the
Medium label that an older version of this project applied, Windows starts the
tray at that lower integrity even from the highest-privilege task.

Run from an elevated Windows PowerShell (install-autostart.cmd requests the
elevation). Pass -Disable to remove the task and any legacy Run entry. Pass
-Restart to stop a currently running tray/server and start the task now.
#>
[CmdletBinding()]
param(
    [switch]$Disable,
    [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$trayExe = Join-Path $projectDir 'AgentBeaconTray.exe'
$taskName = 'AgentBeaconTray'
$taskPath = '\'
$runPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'Agent Beacon'
$port = 8787

function Test-IsAdministrator {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Remove-LegacyRunEntry {
    if (-not (Test-Path $runPath)) { return }
    $entry = Get-ItemProperty -Path $runPath -Name $runName -ErrorAction SilentlyContinue
    if ($null -ne $entry) {
        Remove-ItemProperty -Path $runPath -Name $runName -ErrorAction Stop
        Write-Host "Removed the legacy HKCU Run entry ($runName)."
    }
}

function Test-Beacon {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2
        return [bool]$health.ok
    } catch {
        return $false
    }
}

if (-not (Test-IsAdministrator)) {
    Write-Host 'Administrator rights are required for Agent Beacon autostart.'
    Write-Host 'The tray must run with the highest privileges to read windows of agents such as Doubao that run as administrator.'
    Write-Host 'Double-click install-autostart.cmd (accept the UAC prompt), or run this script from an elevated PowerShell.'
    exit 1
}

if ($Disable) {
    Remove-LegacyRunEntry
    $existing = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-Host 'The AgentBeaconTray scheduled task is already absent.'
    } else {
        Unregister-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Confirm:$false -ErrorAction Stop
        Write-Host 'Removed the AgentBeaconTray scheduled task.'
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $trayExe -PathType Leaf)) {
    throw "AgentBeaconTray.exe was not found at $trayExe"
}

# The executable's integrity label must not be lower than the elevated token
# Task Scheduler hands it. The DSH workspace inherits a Low label, and older
# versions of this project set the exe to Medium as a workaround; either makes
# the tray run at that lower integrity and hide windows of elevated agents.
& icacls.exe $trayExe /setintegritylevel High | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Could not set the integrity label of $trayExe to High (icacls exit $LASTEXITCODE)."
}

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute $trayExe -WorkingDirectory $projectDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings `
    -Description 'Starts Agent Beacon at Windows sign-in with the privileges needed to read elevated agent windows.' `
    -Force | Out-Null

$saved = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop
if ([string]$saved.Principal.RunLevel -ne 'Highest') {
    throw "The scheduled task was registered, but its run level is $($saved.Principal.RunLevel) instead of Highest."
}
Remove-LegacyRunEntry
Write-Host "Autostart enabled: scheduled task $taskName runs $trayExe at Windows sign-in as $user with the highest privileges."
Write-Host 'Set the tray executable integrity label to High.'
Write-Host 'This elevated launch is what allows Agent Beacon to read windows of agents (such as Doubao) that run as administrator.'

if ($Restart) {
    & (Join-Path $PSScriptRoot 'stop-beacon.ps1')
    for ($i = 0; $i -lt 20; $i++) {
        $state = (Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue).State
        if ([string]$state -ne 'Running') { break }
        Start-Sleep -Milliseconds 250
    }
    Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Beacon) { $ready = $true; break }
    }
    if (-not $ready) {
        Write-Host 'The scheduled task was started, but the monitoring service did not become ready.'
        Write-Host 'Check logs\tray.log and logs\server.err.log.'
        exit 1
    }
    Write-Host 'Started the tray from the scheduled task; the monitoring service is running.'
    $running = Get-Process -Name 'AgentBeaconTray' -ErrorAction SilentlyContinue
    if ($running) {
        Write-Host ("AgentBeaconTray PID(s): " + (($running | ForEach-Object { $_.Id }) -join ', '))
    }
} else {
    Write-Host 'The current tray was not restarted. It will switch to the elevated launch at the next Windows sign-in.'
    Write-Host 'To apply the change immediately, run install-autostart.cmd (it stops the old tray/server and starts the task).'
}
