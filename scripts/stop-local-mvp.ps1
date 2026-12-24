param(
  [string]$RuntimeName = "local-mvp"
)

$ErrorActionPreference = "Stop"
if ($RuntimeName -notmatch '^[a-z0-9_-]{1,40}$') {
  throw "Invalid RuntimeName '$RuntimeName'."
}

$RuntimeDir = Join-Path $env:LOCALAPPDATA "NextroAPI\$RuntimeName"
$PidFile = Join-Path $RuntimeDir "pids.json"

if (-not (Test-Path $PidFile)) {
  Write-Host "No running Local MVP PID file found at $PidFile."
  exit 0
}

function Stop-NodeTree([int]$RootPid) {
  $proc = Get-Process -Id $RootPid -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.ProcessName -ne "node") {
    return $false
  }
  # Stop child processes spawned by launcher scripts (dist/server.js, worker-entrypoint.js) first.
  $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $RootPid" -ErrorAction SilentlyContinue
  foreach ($child in $children) {
    Stop-NodeTree -RootPid ([int]$child.ProcessId) | Out-Null
  }
  Stop-Process -Id $RootPid -Force -ErrorAction SilentlyContinue
  return $true
}

$info = Get-Content -Path $PidFile -Raw | ConvertFrom-Json
foreach ($entry in @(
  @{ Name = "Worker"; Id = $info.workerPid },
  @{ Name = "UI"; Id = $info.uiPid },
  @{ Name = "API"; Id = $info.apiPid }
)) {
  if (-not $entry.Id) { continue }
  if (Stop-NodeTree -RootPid ([int]$entry.Id)) {
    Write-Host "Stopped $($entry.Name) process tree (PID $($entry.Id))."
  } else {
    Write-Host "$($entry.Name) process (PID $($entry.Id)) is not running."
  }
}

Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
Write-Host "Local MVP ($RuntimeName) stopped cleanly. PostgreSQL schema '$($info.schema)' is preserved."
