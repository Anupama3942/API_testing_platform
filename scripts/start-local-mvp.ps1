param(
  [int]$ApiPort = 5080,
  [int]$FrontendPort = 3008,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackendDir = Join-Path $RepoRoot "backend"
$FrontendDir = Join-Path $RepoRoot "frontend"
$RuntimeDir = Join-Path $env:LOCALAPPDATA "NextroAPI\local-mvp"
$DistDir = Join-Path $RuntimeDir "frontend-dist"
$PidFile = Join-Path $RuntimeDir "pids.json"
$Schema = "nextroapi_local_mvp"

New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

if (Test-Path $PidFile) {
  throw "Local MVP PID file already exists at $PidFile. Run scripts/stop-local-mvp.ps1 first."
}

foreach ($p in @($ApiPort, $FrontendPort)) {
  $busy = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue
  if ($busy) {
    throw "Port $p is already in use. Stop the existing process or pass a different port."
  }
}

if (-not $SkipBuild) {
  Push-Location $BackendDir
  try {
    npm run build | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Backend build failed." }
  } finally {
    Pop-Location
  }

  Push-Location $FrontendDir
  try {
    $env:VITE_API_BASE_URL = "http://127.0.0.1:$FrontendPort"
    npx vite build --outDir $DistDir --emptyOutDir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Frontend build failed." }
  } finally {
    Remove-Item Env:VITE_API_BASE_URL -ErrorAction SilentlyContinue
    Pop-Location
  }
}

$ApiLog = Join-Path $RuntimeDir "api.log"
$ApiErr = Join-Path $RuntimeDir "api.err.log"
$UiLog = Join-Path $RuntimeDir "ui.log"
$UiErr = Join-Path $RuntimeDir "ui.err.log"

$env:LOCAL_MVP_SCHEMA = $Schema
$env:LOCAL_MVP_API_PORT = "$ApiPort"
$env:LOCAL_MVP_FRONTEND_PORT = "$FrontendPort"
try {
  $apiProc = Start-Process -FilePath "node" `
    -ArgumentList @("`"$PSScriptRoot\local-mvp-api.mjs`"", "`"$BackendDir`"") `
    -WorkingDirectory $RepoRoot `
    -RedirectStandardOutput $ApiLog `
    -RedirectStandardError $ApiErr `
    -WindowStyle Hidden `
    -PassThru

  $uiProc = Start-Process -FilePath "node" `
    -ArgumentList @("`"$PSScriptRoot\local-mvp-proxy.mjs`"", "`"$DistDir`"") `
    -WorkingDirectory $RepoRoot `
    -RedirectStandardOutput $UiLog `
    -RedirectStandardError $UiErr `
    -WindowStyle Hidden `
    -PassThru
} finally {
  Remove-Item Env:LOCAL_MVP_SCHEMA, Env:LOCAL_MVP_API_PORT, Env:LOCAL_MVP_FRONTEND_PORT -ErrorAction SilentlyContinue
}

@{
  schema = $Schema
  apiPid = $apiProc.Id
  uiPid = $uiProc.Id
  apiPort = $ApiPort
  frontendPort = $FrontendPort
  startedAt = (Get-Date).ToUniversalTime().ToString("o")
} | ConvertTo-Json | Set-Content -Path $PidFile -Encoding UTF8

$deadline = (Get-Date).AddSeconds(20)
$healthy = $false
while ((Get-Date) -lt $deadline) {
  try {
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$ApiPort/api/health" -TimeoutSec 2
    if ($resp.status -eq "UP") { $healthy = $true; break }
  } catch {
    Start-Sleep -Milliseconds 250
  }
}

if (-not $healthy) {
  & (Join-Path $PSScriptRoot "stop-local-mvp.ps1")
  throw "Local MVP API failed health check. Inspect logs under $RuntimeDir."
}

Write-Host "NextroAPI Local MVP started (MONITORING_MODE=off, schema=$Schema)"
Write-Host "  API: http://127.0.0.1:$ApiPort"
Write-Host "  UI:  http://127.0.0.1:$FrontendPort"
Write-Host "  Logs: $RuntimeDir"
