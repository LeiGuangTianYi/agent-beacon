#requires -Version 5.1
<#
Registers AgentBeaconTray.exe in the current user's Run key so that it starts
when this Windows user signs in. Pass -Disable to remove the entry.

Only HKCU is written, so no administrator rights are required. This script does
not start or stop the tray; the .cmd wrappers handle that.
#>
[CmdletBinding()]
param(
    [switch]$Disable
)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$trayExe = Join-Path $projectDir 'AgentBeaconTray.exe'
$runPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'Agent Beacon'

if ($Disable) {
    $existing = $null
    try {
        $existing = (Get-ItemProperty -Path $runPath -Name $runName -ErrorAction Stop).$runName
    } catch {
        $existing = $null
    }
    if ($null -eq $existing) {
        Write-Output 'Autostart entry is already absent.'
    } else {
        Remove-ItemProperty -Path $runPath -Name $runName -ErrorAction Stop
        Write-Output 'Removed the Agent Beacon autostart entry.'
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $trayExe -PathType Leaf)) {
    throw "AgentBeaconTray.exe was not found at $trayExe"
}

$command = '"' + $trayExe + '"'
Set-ItemProperty -Path $runPath -Name $runName -Value $command -Type String -ErrorAction Stop
$saved = (Get-ItemProperty -Path $runPath -Name $runName -ErrorAction Stop).$runName
if ($saved -ne $command) {
    throw "The autostart entry could not be verified. Saved value: $saved"
}
Write-Output "Autostart enabled for the current Windows user: $saved"
