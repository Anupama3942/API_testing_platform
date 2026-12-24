$ErrorActionPreference = "Stop"
$RuntimeDir = Join-Path $env:LOCALAPPDATA "NextroAPI\local-mvp"
$PidFile = Join-Path $RuntimeDir "pids.json"

if (-not (Test-Path $PidFile)) {
  Write-Host "No running Local MVP PID file found at $PidFile."
  exit 0
}

$info = Get-Content -Path $PidFile -Raw | ConvertFrom-Json
foreach ($entry in @(@{ Name = "UI"; Id = $info.uiPid }, @{ Name = "API"; Id = $info.apiPid })) {
  if (-not $entry.Id) { continue }
  $proc = Get-Process -Id $entry.Id -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -eq "node") {
    Stop-Process -Id $entry.Id -Force -ErrorAction SilentlyContinue
    Write-Host "Stopped $($entry.Name) process (PID $($entry.Id))."
  } else {
    Write-Host "$($entry.Name) process (PID $($entry.Id)) is not running."
  }
}

Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
Write-Host "Local MVP stopped cleanly. PostgreSQL schema '$($info.schema)' is preserved."
