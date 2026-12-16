#requires -Version 5.1
<#
Stops only the Agent Beacon server process (verified by port and command line),
never an unrelated Node.js process.
#>
$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$port = 8787
$logDir = Join-Path $projectDir 'logs'
$pidFile = Join-Path $logDir 'server.pid'

function Test-AgentBeaconProcess([int]$processId) {
    if ($processId -le 0) { return $false }
    try {
        $info = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction Stop
        return ($info.Name -match '^node(\.exe)?$') -and ($info.CommandLine -match 'server[\\/]index\.js')
    } catch {
        return $false
    }
}

$targetPid = 0
if (Test-Path $pidFile) {
    $raw = Get-Content -Path $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($raw -match '^\d+$' -and (Test-AgentBeaconProcess ([int]$raw))) {
        $targetPid = [int]$raw
    }
}

if (-not $targetPid) {
    $listeners = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    foreach ($listener in $listeners) {
        if (Test-AgentBeaconProcess ([int]$listener.OwningProcess)) {
            $targetPid = [int]$listener.OwningProcess
            break
        }
    }
}

if (-not $targetPid) {
    Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue
    Write-Host 'Agent Beacon is not running.'
    exit 0
}

Stop-Process -Id $targetPid -Force
Start-Sleep -Milliseconds 400
Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue
Write-Host "Agent Beacon stopped (PID $targetPid)."
