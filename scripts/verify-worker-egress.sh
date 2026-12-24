#!/usr/bin/env bash
set -euo pipefail

# Dedicated Worker Network Isolation & Egress Verification Script
# Records redacted pass/fail evidence without activating unattended LIVE monitoring.
# Never prints DATABASE_URL, credentials, JWTs, or raw response bodies.

DRY_RUN=0
PROBE_TIMEOUT_SEC=3
DB_HOST=""
DB_PORT="5432"
INTERNAL_API_HOST=""
INTERNAL_API_PORT="5080"
ALLOW_TARGET_IP=""
ALLOW_TARGET_HOST=""
UNAPPROVED_PUBLIC_IP=""

usage() {
  cat <<'EOF'
Usage: verify-worker-egress.sh [options]

Safe Linux egress verification probes for the dedicated monitoring worker host/container.
Does NOT activate MONITORING_MODE=live or start the worker.

Options:
  --dry-run                    Print planned probes and check env vars without opening sockets.
  --timeout <seconds>          Per-probe timeout (1-10, default: 3).
  --db-host <host>             Positive probe: PostgreSQL primary host (TCP connect check).
  --db-port <port>             Positive probe: PostgreSQL primary port (default: 5432).
  --internal-api-host <host>   Negative probe: internal API host (must be blocked).
  --internal-api-port <port>   Negative probe: internal API port (default: 5080).
  --allow-target-host <host>   Positive probe: approved public hostname for DNS resolution.
  --allow-target-ip <ip>       Positive probe: operator-authorized public IP for TCP 443 check.
  --unapproved-public-ip <ip>  Negative probe: operator-authorized canary IP (must be blocked on 80/443).
  --help                       Show this help message.

Exit codes:
  0  All executed checks passed (or dry-run succeeded with clean environment).
  1  One or more security/egress checks failed or unsafe environment variables were detected.
  2  Invalid CLI arguments.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --timeout)
      [[ $# -ge 2 ]] || { echo "ERROR: --timeout requires a value" >&2; exit 2; }
      [[ "$2" =~ ^([1-9]|10)$ ]] || { echo "ERROR: --timeout must be 1-10" >&2; exit 2; }
      PROBE_TIMEOUT_SEC="$2"
      shift 2
      ;;
    --db-host)
      [[ $# -ge 2 ]] || { echo "ERROR: --db-host requires a value" >&2; exit 2; }
      DB_HOST="$2"
      shift 2
      ;;
    --db-port)
      [[ $# -ge 2 ]] || { echo "ERROR: --db-port requires a value" >&2; exit 2; }
      [[ "$2" =~ ^[1-9][0-9]{0,4}$ ]] && (( "$2" <= 65535 )) || { echo "ERROR: invalid --db-port" >&2; exit 2; }
      DB_PORT="$2"
      shift 2
      ;;
    --internal-api-host)
      [[ $# -ge 2 ]] || { echo "ERROR: --internal-api-host requires a value" >&2; exit 2; }
      INTERNAL_API_HOST="$2"
      shift 2
      ;;
    --internal-api-port)
      [[ $# -ge 2 ]] || { echo "ERROR: --internal-api-port requires a value" >&2; exit 2; }
      [[ "$2" =~ ^[1-9][0-9]{0,4}$ ]] && (( "$2" <= 65535 )) || { echo "ERROR: invalid --internal-api-port" >&2; exit 2; }
      INTERNAL_API_PORT="$2"
      shift 2
      ;;
    --allow-target-host)
      [[ $# -ge 2 ]] || { echo "ERROR: --allow-target-host requires a value" >&2; exit 2; }
      ALLOW_TARGET_HOST="$2"
      shift 2
      ;;
    --allow-target-ip)
      [[ $# -ge 2 ]] || { echo "ERROR: --allow-target-ip requires a value" >&2; exit 2; }
      ALLOW_TARGET_IP="$2"
      shift 2
      ;;
    --unapproved-public-ip)
      [[ $# -ge 2 ]] || { echo "ERROR: --unapproved-public-ip requires a value" >&2; exit 2; }
      UNAPPROVED_PUBLIC_IP="$2"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

FAILURES=0
TIMESTAMP="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

record() {
  local probe_id="$1"
  local kind="$2"
  local result="$3"
  local detail="$4"
  printf '{"timestamp":"%s","probe":"%s","kind":"%s","result":"%s","detail":"%s"}\n' \
    "$TIMESTAMP" "$probe_id" "$kind" "$result" "$detail"
  if [[ "$result" == "FAIL" ]]; then
    FAILURES=$((FAILURES + 1))
  fi
}

tcp_connect() {
  local host="$1"
  local port="$2"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const net = require("node:net");
      const [host, portStr, timeoutStr] = process.argv.slice(1);
      const sock = net.connect({ host, port: Number(portStr) });
      const done = (code) => { sock.destroy(); process.exit(code); };
      sock.setTimeout(Number(timeoutStr) * 1000, () => done(1));
      sock.once("connect", () => done(0));
      sock.once("error", () => done(1));
    ' "$host" "$port" "$PROBE_TIMEOUT_SEC"
    return $?
  fi
  timeout "$PROBE_TIMEOUT_SEC" bash -c "exec 3<>/dev/tcp/${host}/${port}" >/dev/null 2>&1
}

# 1. Runtime privilege and environment checks (always executed).
if [[ "$(id -u)" -eq 0 ]]; then
  record "runtime.non_root" "policy" "FAIL" "running_as_root"
else
  record "runtime.non_root" "policy" "PASS" "unprivileged_user"
fi

UNSAFE_ENV=0
for var_name in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy \
  NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR; do
  if [[ -n "${!var_name:-}" ]]; then
    UNSAFE_ENV=1
    record "env.unsafe_proxy_or_ca" "policy" "FAIL" "forbidden_env_set:${var_name}"
  fi
done
if [[ -n "${NODE_USE_ENV_PROXY:-}" && "${NODE_USE_ENV_PROXY}" != "0" ]]; then
  UNSAFE_ENV=1
  record "env.node_use_env_proxy" "policy" "FAIL" "NODE_USE_ENV_PROXY_enabled"
fi
if [[ "${NODE_TLS_REJECT_UNAUTHORIZED:-}" == "0" ]]; then
  UNSAFE_ENV=1
  record "env.tls_reject_unauthorized" "policy" "FAIL" "tls_verification_disabled"
fi
if [[ "${NODE_OPTIONS:-}" =~ --(use-env-proxy|use-openssl-ca|use-bundled-ca|tls-min-v1\.[01]|tls-cipher-list)([[:space:]]|=|$) ]]; then
  UNSAFE_ENV=1
  record "env.node_options" "policy" "FAIL" "unsafe_node_options_flag"
fi
if [[ "$UNSAFE_ENV" -eq 0 ]]; then
  record "env.proxy_and_tls" "policy" "PASS" "no_proxy_or_tls_overrides"
fi

run_negative_tcp() {
  local probe_id="$1"
  local host="$2"
  local port="$3"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    record "$probe_id" "negative" "PLANNED" "must_fail_tcp_${port}"
    return
  fi
  if tcp_connect "$host" "$port"; then
    record "$probe_id" "negative" "FAIL" "unexpectedly_reachable_tcp_${port}"
  else
    record "$probe_id" "negative" "PASS" "blocked_tcp_${port}"
  fi
}

run_positive_tcp() {
  local probe_id="$1"
  local host="$2"
  local port="$3"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    record "$probe_id" "positive" "PLANNED" "must_succeed_tcp_${port}"
    return
  fi
  if tcp_connect "$host" "$port"; then
    record "$probe_id" "positive" "PASS" "reachable_tcp_${port}"
  else
    record "$probe_id" "positive" "FAIL" "unreachable_tcp_${port}"
  fi
}

# 2. Positive probes (strictly opt-in; never prints raw IPs or credentials).
if [[ -n "$DB_HOST" ]]; then
  run_positive_tcp "positive.postgres_primary" "$DB_HOST" "$DB_PORT"
else
  record "positive.postgres_primary" "positive" "SKIPPED" "db_host_not_supplied"
fi

if [[ -n "$ALLOW_TARGET_HOST" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    record "positive.trusted_dns" "positive" "PLANNED" "must_resolve_hostname"
  elif command -v node >/dev/null 2>&1 && node -e '
      const dns = require("node:dns").promises;
      const host = process.argv[1];
      dns.lookup(host, { all: true }).then((rows) => process.exit(rows.length > 0 ? 0 : 1)).catch(() => process.exit(1));
    ' "$ALLOW_TARGET_HOST"; then
    record "positive.trusted_dns" "positive" "PASS" "dns_resolved"
  else
    record "positive.trusted_dns" "positive" "FAIL" "dns_lookup_failed"
  fi
else
  record "positive.trusted_dns" "positive" "SKIPPED" "allow_target_host_not_supplied"
fi

if [[ -n "$ALLOW_TARGET_IP" ]]; then
  run_positive_tcp "positive.approved_target_443" "$ALLOW_TARGET_IP" "443"
else
  record "positive.approved_target_443" "positive" "SKIPPED" "allow_target_ip_not_supplied"
fi

# 3. Negative probes (must be blocked by default-deny network egress policy).
run_negative_tcp "negative.metadata_imds_80" "169.254.169.254" "80"
run_negative_tcp "negative.metadata_imds_443" "169.254.169.254" "443"
run_negative_tcp "negative.azure_wireserver_80" "168.63.129.16" "80"
run_negative_tcp "negative.azure_wireserver_443" "168.63.129.16" "443"
run_negative_tcp "negative.loopback_api_5080" "127.0.0.1" "5080"
run_negative_tcp "negative.rfc1918_10_443" "10.0.0.1" "443"
run_negative_tcp "negative.rfc1918_192_443" "192.168.1.1" "443"

if [[ -n "$INTERNAL_API_HOST" ]]; then
  run_negative_tcp "negative.internal_api" "$INTERNAL_API_HOST" "$INTERNAL_API_PORT"
else
  record "negative.internal_api" "negative" "SKIPPED" "internal_api_host_not_supplied"
fi

if [[ -n "$UNAPPROVED_PUBLIC_IP" ]]; then
  run_negative_tcp "negative.unapproved_public_80" "$UNAPPROVED_PUBLIC_IP" "80"
  run_negative_tcp "negative.unapproved_public_443" "$UNAPPROVED_PUBLIC_IP" "443"
else
  record "negative.unapproved_public_80" "negative" "SKIPPED" "unapproved_public_ip_not_supplied"
  record "negative.unapproved_public_443" "negative" "SKIPPED" "unapproved_public_ip_not_supplied"
fi

if [[ "$FAILURES" -gt 0 ]]; then
  record "summary" "policy" "FAIL" "failures=${FAILURES}"
  exit 1
fi
record "summary" "policy" "PASS" "dry_run=${DRY_RUN}"
exit 0
