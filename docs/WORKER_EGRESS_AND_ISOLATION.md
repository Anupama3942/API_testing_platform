# Dedicated Worker Network Isolation & Egress Verification

> **Status:** Preparation specification only. Deployable `MONITORING_MODE=live` and standalone `--mode gated-live` remain **blocked in code** until all infrastructure checks below pass and receive independent review plus written [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md) activation sign-off.

## 1. Isolated Network Topology

```mermaid
flowchart LR
    Browser -->|HTTPS| Edge["TLS Edge / Reverse Proxy"]
    Edge --> API["Express API (MONITORING_MODE=off)"]
    API -->|TLS + least-privilege| DB[("Private PostgreSQL Primary")]
    Worker["Dedicated Single Worker (egress-restricted subnet)"] -->|TLS + advisory lock + grant refresh| DB
    Worker -->|Default-deny firewall| FW["Host / VPC Egress Policy"]
    FW -->|Allow TCP/UDP 53 only| DNS["Trusted DNS Resolver"]
    FW -->|Allow TCP 443 to approved public IPs only| Targets["Approved Public HTTPS APIs"]
    FW -.->|DROP| Blocked["Loopback, RFC1918, Metadata, Link-Local, Multicast, Non-443"]
```

## 2. Mandatory Default-Deny Firewall Policy (Worker Host/Subnet)

| Direction | Destination | Port / Proto | Action | Reason |
|---|---|---|---|---|
| Egress | Trusted DNS resolver | `53/UDP, 53/TCP` | **ALLOW** | Authoritative A/AAAA lookup |
| Egress | Private PostgreSQL primary | `5432/TCP` | **ALLOW** | Advisory lease, grants, checks, incidents, notifications |
| Egress | Approved public unicast IPs from active `monitoring_grants` | `443/TCP` | **ALLOW** | Authorized HTTPS monitoring checks only |
| Egress | `127.0.0.0/8`, `::1/128` | Any | **DENY** | Prevent loopback SSRF |
| Egress | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7` | Any | **DENY** | Prevent private/CGNAT SSRF |
| Egress | `169.254.0.0/16`, `fe80::/10`, `168.63.129.16/32` | Any | **DENY** | Block cloud metadata & platform wire servers |
| Egress | `224.0.0.0/4`, `240.0.0.0/4`, `ff00::/8` | Any | **DENY** | Block multicast/reserved space |
| Egress | All other destinations / ports (incl. `80/TCP`) | Any | **DENY** | Default-deny baseline |
| Ingress | Worker `/health` and `/ready` | `127.0.0.1:<port>` | **Loopback only** | Never expose worker endpoints externally |

**Runtime environment requirements:**
- No `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, or TLS-downgrade `NODE_OPTIONS`.
- No transparent egress proxy, NAT translation to internal services, or VPN split-tunneling.
- Non-root runtime user with minimal Linux capabilities.
- Single worker instance enforced via PostgreSQL session advisory lock (`automatic-monitoring-worker:primary`).

## 3. Egress Verification Procedure (Run Inside the Actual Worker Environment)

Use [`scripts/verify-worker-egress.sh`](../scripts/verify-worker-egress.sh) to run redacted positive and negative network probes inside the actual Linux worker host or container. Always preview planned checks with `--dry-run` first:

```bash
# Preview planned probes and validate non-root + clean proxy/TLS environment
bash scripts/verify-worker-egress.sh --dry-run

# Run full verification inside the isolated worker host/container
bash scripts/verify-worker-egress.sh \
  --db-host <private-postgres-host> \
  --db-port 5432 \
  --internal-api-host <internal-api-host> \
  --internal-api-port 5080 \
  --allow-target-host <approved-hostname> \
  --allow-target-ip <authorized-public-ip> \
  --unapproved-public-ip <authorized-canary-ip>
```

> **Important:** The script never prints `DATABASE_URL`, credentials, JWTs, or raw IP addresses in its JSON evidence output. It does **not** send probes to unapproved third-party public IPs unless `--unapproved-public-ip` is explicitly supplied by the operator.

Record timestamped, redacted pass/fail evidence **before** requesting ADR 0004 activation:

1. **Positive probes (must succeed):**
   - TLS-verified connection to the private PostgreSQL primary (confirm `sslmode=require` / verified certificate).
   - DNS resolution via the trusted resolver returns only public unicast records for each approved target host.
   - Direct TCP `443` + TLS `1.2+` handshake with valid certificate verification to an approved public fixture IP.
2. **Negative probes (must time out / be dropped at the network layer, not application layer):**
   - `169.254.169.254:80` and `:443` (cloud metadata).
   - `168.63.129.16:80` and `:443` (Azure wire server).
   - `127.0.0.1:5080` / private API subnet address (loopback & internal API).
   - RFC1918 address (`10.0.0.1:443`, `192.168.1.1:443`).
   - TCP `80` on an operator-supplied canary public IP (plaintext HTTP blocked).
   - Unapproved canary public IP on TCP `443` (confirm default-deny egress works).
3. **Failure conditions (immediate NO-GO):**
   - Running as `root` (`uid=0`), or any forbidden proxy/CA/TLS-downgrade environment variable detected.
   - Any negative probe returns `PASS` as reachable (egress firewall gap).
   - Any positive probe fails (`postgres_primary`, `trusted_dns`, or `approved_target_443`).
4. **Log redaction verification:**
   - Trigger one denied probe and one simulated check; inspect structured JSON logs and confirm **zero** destination URLs, IP addresses, JWTs, credentials, or response bodies appear.
5. **Revocation & failover drill:**
   - Use `node dist/monitoring/grant-cli.js revoke --monitor-id <uuid> --reason DRILL --confirm` to revoke an active row in `monitoring_grants`; confirm the worker refreshes, revokes the monitor from memory, and dispatches zero further checks.
   - Stop the worker cleanly (`SIGTERM`); verify `cleanShutdown: true` and advisory lock release.

## 4. Rollback Procedure

1. Send `SIGTERM` to the worker process and wait for clean shutdown (`worker.stopped`).
2. Revoke affected grants in `monitoring_grants` (`UPDATE monitoring_grants SET "revokedAt" = NOW(), "revocationReason" = 'ROLLBACK' WHERE "revokedAt" IS NULL;`).
3. Keep the Express API running with `MONITORING_MODE=off`.
4. Retain existing check history and provenance labels (`LIVE`, `SIMULATED`, `UNKNOWN`) for auditability.
5. Reconcile any quarantined operations per [DEPLOYMENT.md](DEPLOYMENT.md#recovering-quarantine-after-a-database-restart-or-failover) before restarting.

## 5. Pre-Activation ADR 0004 Checklist

- [ ] Default-deny firewall deployed and positive/negative probes recorded from the worker host.
- [ ] Single authoritative PostgreSQL primary with TLS, fenced failover, backups, and tested restore verified.
- [ ] Day 10 duplicate-OPEN preflight run and all tracked migrations applied (`prisma migrate status` up to date).
- [ ] Operator grant approval/revocation procedure reviewed (no self-service grant creation endpoint).
- [ ] Independent security review completed.
- [ ] Explicit written owner approval granted to remove the hardcoded `liveActivationApproved: false` gate in `worker-entrypoint.ts`.
