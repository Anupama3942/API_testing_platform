param(
  [int]$ApiPort = 5080,
  [int]$FrontendPort = 3008,
  [int]$WorkerHealthPort = 5090,
  [string]$Schema = "nextroapi_local_mvp",
  [string]$RuntimeName = "local-mvp",
  [switch]$NoWorker,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackendDir = Join-Path $RepoRoot "backend"
$FrontendDir = Join-Path $RepoRoot "frontend"

$ForbiddenSchemas = @("public", "day08_manual_qa", "live_mvp_qa", "demo_mvp_qa", "day10_review_bdb90049ad4545bd")
if ($Schema -notmatch '^[a-z_][a-z0-9_]{0,62}$' -or ($ForbiddenSchemas -contains $Schema.ToLower()) -or ($Schema -ne "nextroapi_local_mvp" -and -not $Schema.StartsWith("local_mvp_demo_"))) {
  throw "Forbidden or invalid schema '$Schema'. Use 'nextroapi_local_mvp' or 'local_mvp_demo_<suffix>'."
}
if ($RuntimeName -notmatch '^[a-z0-9_-]{1,40}$') {
  throw "Invalid RuntimeName '$RuntimeName'."
}

$RuntimeDir = Join-Path $env:LOCALAPPDATA "NextroAPI\$RuntimeName"
$DistDir = Join-Path $RuntimeDir "frontend-dist"
$PidFile = Join-Path $RuntimeDir "pids.json"

New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

if (Test-Path $PidFile) {
  throw "Local MVP PID file already exists at $PidFile. Run scripts/stop-local-mvp.ps1 -RuntimeName $RuntimeName first."
}

$portsToCheck = @($ApiPort, $FrontendPort)
if (-not $NoWorker) { $portsToCheck += $WorkerHealthPort }
foreach ($p in $portsToCheck) {
  $busy = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue
  if ($busy) {
    throw "Port $p is already in use. Stop the existing process or pass a different port."
  }
}

# Read-only preflight: fail fast with a clear message if the target schema or required migrations are missing.
$env:LOCAL_MVP_SCHEMA = $Schema
try {
  $preflightScript = @'
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");
(async () => {
  const backendDir = process.cwd();
  const schema = process.env.LOCAL_MVP_SCHEMA;
  const envFile = {};
  for (const line of fs.readFileSync(path.join(backendDir, ".env"), "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    envFile[t.slice(0, i).trim()] = v;
  }
  if (!envFile.DATABASE_URL) { console.error("BACKEND_ENV_INCOMPLETE"); process.exit(2); }
  const migrationsDir = path.join(backendDir, "prisma", "migrations");
  const expected = fs.readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const c = new Client({ connectionString: envFile.DATABASE_URL });
  await c.connect();
  try {
    const exists = await c.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if (exists.rows.length === 0) {
      console.error(`SCHEMA_MISSING: PostgreSQL schema '${schema}' does not exist.`);
      process.exit(3);
    }
    const tbl = await c.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename IN ('_prisma_migrations', 'monitoring_grants')", [schema]);
    const names = new Set(tbl.rows.map((r) => r.tablename));
    if (!names.has("_prisma_migrations")) {
      console.error(`MIGRATIONS_MISSING: Schema '${schema}' has no _prisma_migrations table.`);
      process.exit(4);
    }
    const appliedRes = await c.query(`SELECT migration_name FROM "${schema}"."_prisma_migrations" WHERE finished_at IS NOT NULL`);
    const applied = new Set(appliedRes.rows.map((r) => r.migration_name));
    const missing = expected.filter((m) => !applied.has(m));
    if (missing.length > 0 || !names.has("monitoring_grants")) {
      console.error(`MIGRATIONS_INCOMPLETE: Schema '${schema}' is missing migrations: ${missing.join(", ") || "monitoring_grants"}`);
      process.exit(5);
    }
  } finally {
    await c.end();
  }
})().catch((e) => { console.error("PREFLIGHT_DB_ERROR: " + (e.code || "CONNECTION_FAILED")); process.exit(1); });
'@
  Push-Location $BackendDir
  try {
    $preflightScript | & node - "$BackendDir"
  } finally {
    Pop-Location
  }
  if ($LASTEXITCODE -ne 0) {
    throw "Schema preflight failed for '$Schema' (exit $LASTEXITCODE). Create and migrate '$Schema' first without touching other schemas."
  }
} finally {
  Remove-Item Env:LOCAL_MVP_SCHEMA -ErrorAction SilentlyContinue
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
} elseif (-not (Test-Path (Join-Path $DistDir "index.html"))) {
  throw "Frontend dist not found at $DistDir. Re-run without -SkipBuild."
}

$ApiLog = Join-Path $RuntimeDir "api.log"
$ApiErr = Join-Path $RuntimeDir "api.err.log"
$UiLog = Join-Path $RuntimeDir "ui.log"
$UiErr = Join-Path $RuntimeDir "ui.err.log"
$WorkerLog = Join-Path $RuntimeDir "worker.log"
$WorkerErr = Join-Path $RuntimeDir "worker.err.log"

$env:LOCAL_MVP_SCHEMA = $Schema
$env:LOCAL_MVP_API_PORT = "$ApiPort"
$env:LOCAL_MVP_FRONTEND_PORT = "$FrontendPort"
$env:LOCAL_MVP_WORKER_PORT = "$WorkerHealthPort"
$env:LOCAL_MVP_GRANT_REFRESH_MS = "5000"
$workerProc = $null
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

  if (-not $NoWorker) {
    $workerProc = Start-Process -FilePath "node" `
      -ArgumentList @("`"$PSScriptRoot\local-mvp-worker.mjs`"", "`"$BackendDir`"") `
      -WorkingDirectory $RepoRoot `
      -RedirectStandardOutput $WorkerLog `
      -RedirectStandardError $WorkerErr `
      -WindowStyle Hidden `
      -PassThru
  }
} finally {
  Remove-Item Env:LOCAL_MVP_SCHEMA, Env:LOCAL_MVP_API_PORT, Env:LOCAL_MVP_FRONTEND_PORT, Env:LOCAL_MVP_WORKER_PORT, Env:LOCAL_MVP_GRANT_REFRESH_MS -ErrorAction SilentlyContinue
}

@{
  schema = $Schema
  runtimeName = $RuntimeName
  apiPid = $apiProc.Id
  uiPid = $uiProc.Id
  workerPid = if ($workerProc) { $workerProc.Id } else { $null }
  apiPort = $ApiPort
  frontendPort = $FrontendPort
  workerHealthPort = if ($workerProc) { $WorkerHealthPort } else { $null }
  workerMode = if ($workerProc) { "simulated" } else { "disabled" }
  startedAt = (Get-Date).ToUniversalTime().ToString("o")
} | ConvertTo-Json | Set-Content -Path $PidFile -Encoding UTF8

$deadline = (Get-Date).AddSeconds(25)
$apiHealthy = $false
$workerHealthy = $NoWorker.IsPresent
while ((Get-Date) -lt $deadline) {
  if (-not $apiHealthy) {
    try {
      $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$ApiPort/api/health" -TimeoutSec 2
      if ($resp.status -eq "UP") { $apiHealthy = $true }
    } catch { }
  }
  if (-not $workerHealthy) {
    try {
      $wResp = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkerHealthPort/ready" -TimeoutSec 2
      if ($wResp.success -eq $true -and $wResp.data.state -eq "READY" -and $wResp.data.mode -eq "simulated") {
        $workerHealthy = $true
      }
    } catch { }
  }
  if ($apiHealthy -and $workerHealthy) { break }
  Start-Sleep -Milliseconds 300
}

if (-not ($apiHealthy -and $workerHealthy)) {
  & (Join-Path $PSScriptRoot "stop-local-mvp.ps1") -RuntimeName $RuntimeName
  throw "Local MVP failed health checks (apiHealthy=$apiHealthy, workerHealthy=$workerHealthy). Inspect logs under $RuntimeDir."
}

Write-Host "NextroAPI Local MVP started (API MONITORING_MODE=off, worker=simulated, schema=$Schema)"
Write-Host "  API:    http://127.0.0.1:$ApiPort"
Write-Host "  UI:     http://127.0.0.1:$FrontendPort"
if (-not $NoWorker) {
  Write-Host "  Worker: http://127.0.0.1:$WorkerHealthPort/ready (SIMULATED only; LIVE gated)"
}
Write-Host "  Logs:   $RuntimeDir"
