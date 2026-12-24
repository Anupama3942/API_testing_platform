param(
  [Parameter(Mandatory = $true)]
  [switch]$ConfirmApprovedTarget,

  [Parameter(Mandatory = $true)]
  [string]$AllowedTargetsJson,

  [Parameter(Mandatory = $true)]
  [string]$GrantsJson,

  [ValidateRange(1, 50)]
  [int]$MaxChecks = 4,

  [string]$Schema = "nextroapi_local_mvp"
)

$ErrorActionPreference = "Stop"
if (-not $ConfirmApprovedTarget) {
  throw "Pass -ConfirmApprovedTarget to explicitly authorize one bounded LIVE monitoring session."
}
if ([string]::IsNullOrWhiteSpace($Schema) -or $Schema.ToLowerInvariant() -eq "public" -or $Schema -notmatch '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') {
  throw "A valid non-public schema name is required."
}

# Reject ambient proxy, CA, and TLS-downgrade variables without printing their values.
$unsafeVars = @(
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"
)
foreach ($var in $unsafeVars) {
  if ([Environment]::GetEnvironmentVariable($var)) {
    throw "Refusing to run with unsafe environment variable set: $var"
  }
}
if ($env:NODE_USE_ENV_PROXY -and $env:NODE_USE_ENV_PROXY -ne "0") {
  throw "Refusing to run with NODE_USE_ENV_PROXY enabled."
}
if ($env:NODE_TLS_REJECT_UNAUTHORIZED -eq "0") {
  throw "Refusing to run with NODE_TLS_REJECT_UNAUTHORIZED=0."
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackendDir = Join-Path $RepoRoot "backend"
$EnvPath = Join-Path $BackendDir ".env"
if (-not (Test-Path $EnvPath)) {
  throw "backend/.env not found."
}

# Read DATABASE_URL in memory without logging or committing secrets.
$rawDbUrl = $null
foreach ($line in (Get-Content -Path $EnvPath)) {
  $trimmed = $line.Trim()
  if ($trimmed.StartsWith("DATABASE_URL=")) {
    $val = $trimmed.Substring("DATABASE_URL=".Length).Trim()
    if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
      $val = $val.Substring(1, $val.Length - 2)
    }
    $rawDbUrl = $val
    break
  }
}
if (-not $rawDbUrl) {
  throw "DATABASE_URL missing in backend/.env."
}

$env:RAW_LOCAL_MVP_DB_URL = $rawDbUrl
$env:TARGET_LOCAL_MVP_SCHEMA = $Schema
try {
  $scopedUrl = @'
const u = new URL(process.env.RAW_LOCAL_MVP_DB_URL);
u.searchParams.set("schema", process.env.TARGET_LOCAL_MVP_SCHEMA);
process.stdout.write(u.toString());
'@ | node
  if ($LASTEXITCODE -ne 0 -or -not $scopedUrl) { throw "Failed to build scoped DATABASE_URL." }
} finally {
  Remove-Item Env:RAW_LOCAL_MVP_DB_URL, Env:TARGET_LOCAL_MVP_SCHEMA -ErrorAction SilentlyContinue
}

$env:DATABASE_URL = $scopedUrl
$env:MONITORING_LIVE_EGRESS = "restricted"
$env:MONITORING_LIVE_ALLOWED_TARGETS_JSON = $AllowedTargetsJson
$env:MONITORING_LIVE_GRANTS_JSON = $GrantsJson

Write-Host "Starting ONE bounded LIVE monitoring session (schema=$Schema, maxChecks=$MaxChecks, UNATTESTED workstation run)..."
Push-Location $BackendDir
try {
  node dist/monitoring/live-mvp-runner.js --configurable --confirm-approved-target --max-checks $MaxChecks
  if ($LASTEXITCODE -ne 0) {
    throw "Bounded LIVE runner exited with code $LASTEXITCODE."
  }
} finally {
  Pop-Location
  Remove-Item Env:DATABASE_URL, Env:MONITORING_LIVE_EGRESS, Env:MONITORING_LIVE_ALLOWED_TARGETS_JSON, Env:MONITORING_LIVE_GRANTS_JSON -ErrorAction SilentlyContinue
}
