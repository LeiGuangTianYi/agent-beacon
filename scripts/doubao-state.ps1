param([string]$ProcessName = 'Doubao')

# Agent Beacon - Doubao UI state probe.
# Emits one compact JSON line. Kept read-only: it never clicks or types.
#
# Deliberately avoids Add-Type -TypeDefinition: compiling C# needs a temp file
# and fails with "A required privilege is not held by the client" when this
# runs under the tray's token, while an interactive shell hides the problem.
# Loading the UIAutomation assemblies is enough.
#
# Reported cases, kept apart on purpose:
#   visible window          -> ok=true, visible=true, full UIA state
#   process alive, no visible window (closed to the notification area)
#                           -> ok=true, visible=false   (agent is NOT offline)
#   process really gone     -> ok=false, error=process_not_found

$ErrorActionPreference = 'Stop'
# When stdout is redirected to Node, Windows PowerShell defaults to the ANSI
# code page. Force UTF-8 so Chinese window titles survive the pipe.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Emit([hashtable]$value) {
  $value | ConvertTo-Json -Compress -Depth 4
  exit 0
}

try {
  $processes = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
  if ($processes.Count -eq 0) {
    Emit @{ ok = $false; error = 'process_not_found'; processCount = 0 }
  }

  # A hidden window reports no main window handle. That is not a failure: the
  # process is alive, the user simply closed the window to the tray.
  $process = $processes |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
    Select-Object -First 1

  if (-not $process) {
    Emit @{
      ok = $true
      pid = [int]$processes[0].Id
      visible = $false
      readable = $false
      title = ''
      generating = $false
      buttons = @()
      buttonCount = 0
      elementCount = 0
      processCount = $processes.Count
    }
  }

  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes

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
    visible = $true
    # A tree with only the window itself means the accessibility subtree was
    # refused, typically because Doubao runs at a higher integrity level than
    # this probe. Reporting "idle" from an empty tree would be a guess.
    readable = ($all.Count -gt 1)
    title = [string]$root.Current.Name
    generating = $generating
    buttons = $buttons
    buttonCount = $buttonCount
    elementCount = $all.Count
    processCount = $processes.Count
  }
} catch {
  Emit @{ ok = $false; error = $_.Exception.Message; processRunning = $true }
}
