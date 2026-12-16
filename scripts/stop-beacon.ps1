#requires -Version 5.1
<#
Stops the Agent Beacon tray and the server together. The tray is stopped first
so its watchdog cannot restart the server. Only a tray executable that lives
in this project folder is stopped; no unrelated process is touched.
#>
$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$trayExe = Join-Path $projectDir 'AgentBeaconTray.exe'

$stoppedTray = 0
try {
    $trays = Get-Process -Name 'AgentBeaconTray' -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.Equals($trayExe, [System.StringComparison]::OrdinalIgnoreCase) }
    foreach ($tray in $trays) {
        Stop-Process -Id $tray.Id -Force -ErrorAction SilentlyContinue
        $stoppedTray++
    }
} catch {
    # If the executable path cannot be queried, do not guess and kill by name.
}

if ($stoppedTray -gt 0) {
    Start-Sleep -Milliseconds 400
    Write-Host "Agent Beacon tray stopped ($stoppedTray)."
}

& (Join-Path $PSScriptRoot 'stop-server.ps1')
