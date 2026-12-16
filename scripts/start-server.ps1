#requires -Version 5.1
<#
Starts the Agent Beacon server in the background (hidden window) and waits
until http://127.0.0.1:8787/api/health answers. Safe to run repeatedly.
#>
param([switch]$Open)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$port = 8787
$dashboardUrl = "http://127.0.0.1:$port/"
$logDir = Join-Path $projectDir 'logs'
$pidFile = Join-Path $logDir 'server.pid'

if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir | Out-Null
}

function Test-Beacon {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2
        return [bool]$health.ok
    } catch {
        return $false
    }
}

if (Test-Beacon) {
    Write-Host 'Agent Beacon is already running.'
    Write-Host "Dashboard: $dashboardUrl"
    if ($Open) { Start-Process $dashboardUrl }
    exit 0
}

# Do not blindly take the first node.exe on PATH. Agent sandboxes (Doubao,
# LobsterAI) put their own bundled Node runtime at the front of PATH; a server
# launched with one of those is isolated from the desktop and cannot read the
# app windows through UI Automation (Doubao would always look offline).
$node = $null
$candidates = @()
if ($env:AGENT_BEACON_NODE) { $candidates += $env:AGENT_BEACON_NODE }
if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
$candidates += 'E:\Nodejs\node.exe'
$node = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $node) {
    $node = Get-Command node -CommandType Application -All -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Source -match '(?i)\\node(\.exe)?$' -and
            $_.Source -notmatch '(?i)(Doubao|sandbox_runtime|LobsterAI|\\cowork\\)'
        } |
        Select-Object -First 1 -ExpandProperty Source
}
if (-not $node) {
    Write-Host 'Node.js 22.5 or newer was not found. Install Node.js and run this again.'
    exit 1
}

$stdout = Join-Path $logDir 'server.out.log'
$stderr = Join-Path $logDir 'server.err.log'
$nodeProcess = Start-Process -FilePath $node -ArgumentList @('server/index.js') `
    -WorkingDirectory $projectDir -RedirectStandardOutput $stdout -RedirectStandardError $stderr `
    -WindowStyle Hidden -PassThru
Set-Content -Path $pidFile -Value $nodeProcess.Id -Encoding ASCII

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Beacon) { $ready = $true; break }
    if ($nodeProcess.HasExited) { break }
}

if (-not $ready) {
    Write-Host 'Agent Beacon did not become ready. Check the logs:'
    Write-Host "  $stdout"
    Write-Host "  $stderr"
    if (Test-Path $stderr) { Get-Content $stderr -Tail 15 }
    exit 1
}

Write-Host "Agent Beacon started (PID $($nodeProcess.Id))."
Write-Host "Dashboard: $dashboardUrl"
Write-Host "Logs:      $logDir"
if ($Open) { Start-Process $dashboardUrl }
