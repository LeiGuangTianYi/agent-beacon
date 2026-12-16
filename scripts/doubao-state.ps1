param([string]$ProcessName = 'Doubao')

# Agent Beacon - Doubao UI state probe.
# Emits one compact JSON line. Kept read-only: it never clicks or types.

$ErrorActionPreference = 'Stop'
# When stdout is redirected to Node, Windows PowerShell defaults to the ANSI
# code page. Force UTF-8 so Chinese window titles survive the pipe.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Emit([hashtable]$value) {
  $value | ConvertTo-Json -Compress -Depth 4
  exit 0
}

try {
  $process = @(
    Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  ) | Select-Object -First 1
  if (-not $process) { Emit @{ ok = $false; error = 'window_not_found' } }

  $root = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
  $all = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition
  )

  $generating = $false
  $buttonSet = [System.Collections.Generic.HashSet[string]]::new()
  $buttonCount = 0
  for ($i = 0; $i -lt $all.Count; $i++) {
    $element = $all.Item($i)
    $current = $element.Current
    $className = [string]$current.ClassName
    # The composer's stop control is an unnamed group. While Doubao is
    # generating it carries a generated CSS class containing "break-btn".
    if ($className -match 'break-btn') { $generating = $true }
    if ($current.ControlType.ProgrammaticName -eq 'ControlType.Button') {
      $name = (([string]$current.Name) -replace '\s+', ' ').Trim()
      if ($name -and $name.Length -le 80) {
        [void]$buttonSet.Add($name)
        $buttonCount++
      }
    }
  }

  $buttons = @($buttonSet) | Sort-Object
  Emit @{
    ok = $true
    pid = $process.Id
    title = [string]$root.Current.Name
    generating = $generating
    buttons = $buttons
    buttonCount = $buttonCount
    elementCount = $all.Count
  }
} catch {
  Emit @{ ok = $false; error = $_.Exception.Message }
}
