# ADR 0004 Activation Review, Verification Evidence & Rollback Runbook

> **Decision Status:** **NO-GO for unattended production `LIVE` activation.**
> Application integration code is implemented and verified with mocked transports behind the hardcoded disabled gate (`liveActivationApproved: false` in `worker-entrypoint.ts`; `MONITORING_MODE=live` rejected in `env.ts`). Independent Linux egress isolation, PostgreSQL TLS/backup/failover verification, and written owner sign-off remain **pending**.

## 1. End-to-End Integration Audit

| Component | Status | Evidence / Gap |
| --- | --- | --- |
| Express API startup gate (`env.ts`) | **Verified closed** | Rejects `MONITORING_MODE=live` (`LIVE_MONITORING_UNAVAILABLE`) before binding |
| Standalone worker CLI (`worker-entrypoint.ts`) | **Verified closed** | Rejects `--mode gated-live` (`LIVE_ACTIVATION_BLOCKED`) before DB connect |
| DB-backed grants (`grant-store.ts`) | **Verified** | `monitoring_grants` partial unique active index, `CHECK` constraints, tenant/URL/method binding, public IP check |
| Reference-stable `LivePolicy` adapter (`createDatabaseLivePolicy`) | **Implemented (Phase 4)** | Bridges `DatabaseGrantPolicy` to `createLiveTransport`; preserves frozen `LiveEndpoint` reference identity and evicts immediately on revocation/expiry/mutation |
| Gated LIVE wiring (`gated-live-wiring.ts`) | **Implemented (Phase 4)** | Connects `DatabaseGrantPolicy` → `createDatabaseLivePolicy` → `createLiveTransport` → `CheckRepository(CheckSource.LIVE)` (with `dispatchAuthorization`) → `WorkerRuntime`; unwired from CLI & API until sign-off |
| Atomic persistence (`check-repository.ts`) | **Verified** | Writes `monitor_checks` (`source: LIVE`), `monitors.statusSource = LIVE`, Day 10 `incidents`, Day 11 `notifications`, Day 12 `notification_preferences` inside one bounded fenced transaction |
| Analytics provenance (`analytics.service.ts`) | **Verified** | Strict `LIVE` / `SIMULATED` / `UNKNOWN` separation; `attestationStatus: "UNATTESTED"` |
| Operator grant tooling (`grant-cli.ts`) | **Verified** | Requires `--confirm` for mutations, validates public DNS, redacts IPs and `DATABASE_URL` |
| Worker host egress firewall | **BLOCKED (infra)** | No production Linux default-deny VPC/firewall host is provisioned yet |
| PostgreSQL TLS, WAL archiving & failover | **BLOCKED (infra)** | Local PostgreSQL 18.6 has `ssl = off` and `archive_mode = off` |
| Separate DB roles (migrator / API / worker) | **BLOCKED (infra)** | Local dev uses a single non-superuser role across schemas |

## 2. Recorded Local Host Verification Evidence (2026-12-24)

### 2.1 Container Egress Probes (`scripts/verify-worker-egress.sh`)

> **Important:** Do **not** treat local Docker results as proof of production default-deny egress isolation.

| Environment | Result | Details |
| --- | --- | --- |
| Docker `--network none` (`dry_run=0`) | **Partial** | `runtime.non_root: PASS`, `env.proxy_and_tls: PASS`, 7 internal/metadata/RFC1918 negative probes `PASS` (`blocked_tcp_*`, because no network interface exists). All 3 positive probes and `unapproved_public_80/443` were `SKIPPED`. |
| Docker default bridge (`dry_run=0`) | **Not Sufficient** | `runtime.non_root: PASS`, `env.proxy_and_tls: PASS`, 7 internal/metadata/RFC1918 probes returned `blocked_tcp_*` only because no listeners existed at those addresses — **no default-deny firewall was verified**. Positive DB/DNS/approved-443 and unapproved canary probes were `SKIPPED`. |
| Production Linux worker host/VPC | **NOT EXECUTED** | Required before ADR 0004 sign-off. |

### 2.2 Read-Only PostgreSQL Audit (Local Dev Server — Redacted)

| Setting | Observed Value | Production Requirement | Status |
| --- | --- | --- | --- |
| `server_version` | `18.6` | Supported patched release | PASS |
| `urlSslMode` | `unspecified` | `sslmode=verify-full` (or `require` with pinned CA) | **FAIL** |
| `ssl` (`pg_stat_ssl.ssl`) | `off` (`false`) | `on` (`true`, TLS 1.2+) | **FAIL** |
| `wal_level` | `replica` | `replica` or higher | PASS |
| `archive_mode` | `off` | `on` with encrypted off-host WAL archiving + tested PITR | **FAIL** |
| `synchronous_commit` | `on` | `on` (preserve acknowledged revocations) | PASS |
| `pg_is_in_recovery()` | `false` | Verified single primary with fenced old primaries | Local only |
| Role flags (`super`/`createdb`/`createrole`/`bypassrls`) | all `false` | Dedicated least-privilege API, worker, and migrator roles | Partial (table-level split needed) |

## 3. ADR 0004 Activation Approval Checklist

All boxes must be verified with timestamped evidence before removing the hardcoded `liveActivationApproved: false` gate in `worker-entrypoint.ts`:

- [ ] **Linux egress firewall deployed:** Default-deny egress allowing only trusted DNS (`53`), private PostgreSQL (`5432`), and approved public HTTPS IPs (`443`).
- [ ] **Real positive probes passed** inside the actual worker host/container (`positive.postgres_primary`, `positive.trusted_dns`, `positive.approved_target_443`).
- [ ] **Real negative probes passed** inside the actual worker host/container (metadata `169.254.169.254:80/443`, wire server `168.63.129.16:80/443`, loopback/internal API, RFC1918, and operator-supplied unapproved canary public IP `80/443`).
- [ ] **Proxy & TLS environment clean:** Zero `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`, `NODE_USE_ENV_PROXY`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, custom CA overrides, or TLS-downgrade `NODE_OPTIONS`.
- [ ] **PostgreSQL TLS enabled:** `ssl = on`, `pg_stat_ssl.ssl = true`, verified certificate chain (`sslmode=verify-full`).
- [ ] **Primary fencing & PITR verified:** Old primaries fenced, `archive_mode = on`, backup restore drill executed and documented, recovery point preserves acknowledged revocations.
- [ ] **Least-privilege DB roles:** Separate `migrator`, `api_runtime`, and `worker_runtime` roles with minimum table permissions.
- [ ] **Migrations & preflight clean:** Day 10 duplicate-OPEN preflight passed; all 6 tracked Prisma migrations applied (`prisma migrate status`).
- [ ] **Single-instance worker verified:** Advisory lock `automatic-monitoring-worker:primary` active; duplicate worker rejected with `WORKER_ALREADY_ACTIVE`.
- [ ] **Log redaction verified:** Structured JSON logs inspected after a denied probe and a live check — zero URLs, IPs, JWTs, credentials, or bodies.
- [ ] **Independent security review:** Completed and signed off.
- [ ] **Written owner approval:** Obtained separately before editing `worker-entrypoint.ts` or enabling any cloud deployment.

*Reviewer sign-off:* `PENDING` · *Product owner sign-off:* `PENDING` · *Target environment:* `NOT PROVISIONED`

## 4. Controlled Activation Procedure (Post-Approval Only)

1. Confirm all checklist items above are signed and archived with redacted evidence.
2. Keep the Express API deployed with `MONITORING_MODE=off`.
3. Provision **one** initial approved monitor grant via `node dist/monitoring/grant-cli.js create ... --confirm` (minimum `60s` interval, `<= 5000ms` timeout, explicit `--expires-at`).
4. Build and deploy the reviewed worker image (`Dockerfile.worker`) on the isolated Linux host with `user: node`, read-only root filesystem (where compatible), and loopback-only health port (`5090`).
5. Start **one** worker instance (canary) after an explicit reviewed commit wires `createGatedLiveWorker` behind the approved release artifact.
6. Verify `/health` and `/ready` return `200` on `127.0.0.1:5090`, structured logs stay redacted, and the first scheduled check persists with `source = LIVE`.
7. Verify Day 08 analytics, Day 10 incident transitions, and Day 11/12 notification behavior for the canary monitor before approving any additional grants.

## 5. Emergency Rollback Procedure

1. Send `SIGTERM` to the worker container and wait for `worker.stopped` (`cleanShutdown: true`) and advisory lock release.
2. Revoke active grants immediately:
   ```bash
   node dist/monitoring/grant-cli.js revoke --monitor-id <uuid> --reason EMERGENCY_ROLLBACK --confirm
   ```
   (Or revoke all active grants via SQL on the authoritative primary: `UPDATE monitoring_grants SET "revokedAt" = NOW(), "revocationReason" = 'EMERGENCY_ROLLBACK' WHERE "revokedAt" IS NULL;`)
3. Keep the Express API running with `MONITORING_MODE=off`.
4. Preserve all `monitor_checks`, `incidents`, and `notifications` rows with their original provenance (`LIVE`, `SIMULATED`, `UNKNOWN`) for auditability.
5. Reconcile any quarantined operations per [DEPLOYMENT.md](DEPLOYMENT.md#recovering-quarantine-after-a-database-restart-or-failover) before restarting.

## 6. Exact MVP Completion Criteria

- **Code & Automated Verification MVP (achievable locally):**
  - All Days 01–12 + Worker Phases 1–4 tests pass on a fresh migrated disposable schema with all 6 migrations.
  - Mocked-transport end-to-end `gated-live` pipeline test passes (grants → DNS/TLS/dispatch permit → `LIVE` check → `UNATTESTED` analytics → incident `OPEN`/`RESOLVED` → notification → preference suppression → revocation).
  - Non-root API and worker Docker builds pass security-gate checks (`MONITORING_MODE=live` and `--mode gated-live` fail closed).
  - Frontend build, lint, and Playwright tests pass; dependency audits report `0` high/critical vulnerabilities.
- **Unattended Production LIVE MVP (requires external infra):**
  - Every item in Section 3 checked with timestamped evidence from the real Linux deployment environment, plus written owner approval and a verified canary rollout.
