# Standalone Local HTTPBin Monitoring MVP Plan (Option A)

> **Status:** Implemented and verified locally with **mocked network doubles** and **isolated disposable PostgreSQL schemas** only. **No real external HTTP or DNS requests have been executed.** Deployable `MONITORING_MODE=live` remains rejected at startup per [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md).

## 1. Local-only limitations & ADR 0004 preservation

- **Option A architecture:** All deployable entrypoints ([`backend/src/app.ts`](../backend/src/app.ts), [`backend/src/server.ts`](../backend/src/server.ts), [`backend/src/config/env.ts`](../backend/src/config/env.ts)) remain unchanged. `MONITORING_MODE=live` still exits before HTTP binding or worker startup with `LIVE_MONITORING_UNAVAILABLE`.
- **Standalone CLI runner:** [`backend/src/monitoring/live-mvp-runner.ts`](../backend/src/monitoring/live-mvp-runner.ts) is never imported by `app.ts` or `server.ts`, never auto-started by `npm start`, and does **not** load `backend/.env` automatically.
- **No OS-level egress attestation:** Running a local CLI on a developer workstation relies on application-level SSRF controls and operator discipline. `MONITORING_LIVE_EGRESS=restricted` is an operator attestation string only; it cannot verify OS firewall rules, transparent proxies, VPN split-tunneling, or private routing tables.
- **Provenance honesty:** Recorded checks are stored with `source = 'LIVE'`, which represents **unattested observed discrete HTTP check outcomes** only. Day 08 analytics surfaces `attestationStatus: "UNATTESTED"` and `observedSuccessRate`—never continuous uptime, SLA compliance, or independently attested availability.
- **Deferred work:** Day 09 Incident Management (`OPEN`/`RESOLVED` lifecycle) remains deferred until this monitoring MVP smoke test is verified.

## 2. Exact approved target restrictions

The standalone runner hardcodes all MVP target limits:

| Control | Value / Rule |
| :--- | :--- |
| Approved host | `httpbin.org` only |
| Approved URL | `https://httpbin.org/status/200` (exact match; no query, fragment, port, credentials, or encoded path) |
| Approved method | `GET` only (`HEAD` and other methods rejected) |
| Maximum grants | `1` exact `(monitorId, userId, url, method, addresses)` grant |
| Minimum interval | `60` seconds (clamped in scheduler and verified on DB monitor row) |
| Minimum failure backoff | `60,000` ms (`60` seconds floor on `CHECK_FAILED` / `DESTINATION_DENIED`) |
| Maximum check timeout | `5,000` ms (`LIVE_TIMEOUT_MS`), regardless of higher DB monitor timeout |
| Bounded run cap | `--max-checks <1..20>` (defaults to `5`) |
| Explicit confirmation | `--confirm-approved-target` CLI flag required |
| Database target | Explicit non-`public` schema query param required (`?schema=<name>`); duplicate `schema` or `sslmode` params rejected |
| Single-instance lock | Dedicated PostgreSQL session advisory lock (`live-mvp-runner:httpbin`) |
| Response handling | Headers max `8192` bytes, HTTP/1.1 only, `agent: false`, 3xx → `DOWN / REDIRECT_REFUSED`, body immediately destroyed via `response.destroy()` |
| Environment bypass blocking | Rejects `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (case-insensitive), `NODE_USE_ENV_PROXY != "0"`, `NODE_TLS_REJECT_UNAUTHORIZED === "0"`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, and `NODE_OPTIONS` flags `--use-env-proxy`, `--use-openssl-ca`, `--use-bundled-ca`, `--tls-min-v1.0`, `--tls-min-v1.1`, `--tls-cipher-list` |
| Log hygiene | Fixed category strings and numeric counts only; no URLs, IPs, connection strings, headers, cookies, or stack traces |

Other HTTPBin endpoints (such as `/status/500` or `/redirect/1`) remain **rejected** unless explicitly approved and added in a future change.

## 3. Setup prerequisites

1. Node.js compatible with the backend lockfile and compiled output (`cd backend && npm run build`).
2. Local PostgreSQL instance with a **disposable, migrated schema** (never `public`). Both migrations must be applied:
   - `20261221171422_init`
   - `20261223090000_add_check_source`
3. Normal backend API running with `MONITORING_MODE=off` against that disposable schema (to create the isolated QA user/monitor and view Day 08 `/analytics`).
4. Explicit environment variables passed in the operator's shell (the runner intentionally ignores `.env`):
   - `DATABASE_URL` pointing to the disposable schema (`?schema=<non_public_name>`)
   - `MONITORING_LIVE_EGRESS=restricted`
   - `MONITORING_LIVE_GRANTS_JSON` containing **one** exact grant for the monitor created in step 3 and freshly inspected public IPv4/IPv6 addresses.
5. No proxy or TLS/CA override environment variables set in the shell.

## 4. Automated verification results (local mocks & disposable schema only)

All checks executed locally with **zero external HTTP or DNS requests**:

| Command / Check | Result |
| :--- | :--- |
| `backend`: `npm run build` (`tsc`) | Passed (exit `0`, 0 errors) |
| `backend`: `npx tsc --noEmit --strict --ignoreConfig --target ES2022 --module CommonJS --esModuleInterop --skipLibCheck --types node tests/live-monitoring.test.ts tests/live-mvp-runner.test.ts` | Passed (exit `0`, 0 errors) |
| `backend`: `npm test` (disposable schema `cfg_mvp_ver_2b32ab562b0e`, both migrations applied, dropped in `finally`) | **134 / 134 passed**, `0` failed, `0` cancelled, `0` skipped, `0` todo (`14,070.62 ms`) |
| `backend`: `npm audit --audit-level=high` | Passed (exit `0`, `found 0 vulnerabilities`) |

Coverage includes:
- Exact host, URL, and method allowlist enforcement (`httpbin.org`, `https://httpbin.org/status/200`, `GET` only) and `maxGrants: 1`.
- Unsafe proxy, `NO_PROXY`, CA-override, and TLS-downgrade environment variable rejection.
- Public IPv4/IPv6 validation, DNS pinning, rebinding defense, peer/port/TLS verification, and `agent: false`.
- 3xx redirect refusal, timeouts capped at `5000 ms`, cancellation, and `response.destroy()` body discard.
- Scheduler `minimumIntervalSeconds: 60` and `minimumBackoffMs: 60_000` floors.
- CLI `--confirm-approved-target` requirement, `--max-checks` bounds (`1..20`, default `5`), `public`/missing/duplicate schema rejection.
- Single-runner PostgreSQL advisory lock blocking concurrent execution and releasing on shutdown.
- Target validation failing closed on mismatched URL/method, disabled monitor, sub-60s interval, missing monitor, or wrong owner.
- Cross-process monitor disable before dispatch resulting in `DESTINATION_DENIED` and zero persisted rows.
- `SIGINT` cancelling an in-flight stalled check cleanly with zero persisted rows and lock release.
- Bounded `--max-checks 2` run persisting `source = 'LIVE'` checks, sanitized logs, strict `LIVE`/`SIMULATED`/`UNKNOWN` analytics separation, `attestationStatus: "UNATTESTED"`, URL omission, and tenant isolation.
- Deployable `dist/server.js` still rejecting `MONITORING_MODE=live` with `LIVE_MONITORING_UNAVAILABLE`.

**Not executed here:**
- `backend/tests/simulation-isolation.integration.test.ts` (requires an unprivileged Linux container with read-only mounted Unix socket).
- Real outbound `https://httpbin.org/status/200` smoke test (awaiting explicit owner approval).

## 5. Security go / no-go checklist (before real smoke test)

- [ ] Explicit owner approval obtained for a bounded real outbound check against `https://httpbin.org/status/200`.
- [ ] `MONITORING_MODE=live` still rejected by `dist/server.js` (confirmed in Section 4).
- [ ] Disposable schema migrated (`public` and `day08_manual_qa` untouched).
- [ ] Exactly one monitor created under a disposable QA account with `url = https://httpbin.org/status/200`, `method = GET`, `interval = 60`, `timeout = 5000`, `expectedStatus = 200`, `isActive = true`.
- [ ] Fresh `httpbin.org` public DNS addresses inspected manually by the owner right before running.
- [ ] Shell verified free of proxy and CA/TLS override environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_OPTIONS`).
- [ ] Owner understands this workstation runner does **not** have independently verified OS-level default-deny egress.
- [ ] Owner understands static IP pinning fails closed (`DESTINATION_DENIED`) if `httpbin.org` rotates AWS ELB IPs or if `resolve6` returns a non-`ENODATA` error.

## 6. Proposed bounded real smoke-test procedure (DO NOT execute without approval)

When explicitly approved by the owner, run in Windows PowerShell:

1. Ensure the disposable migrated schema (e.g., `live_mvp_qa`) exists and the normal API server runs against it with `MONITORING_MODE=off`.
2. Create one monitor via the UI/API: `name = "HTTPBin Status 200 (MVP)"`, `url = "https://httpbin.org/status/200"`, `method = "GET"`, `interval = 60`, `timeout = 5000`, `expectedStatus = 200`, `isActive = true`. Record its `monitorId` and owning `userId`.
3. Inspect current DNS records manually:
   ```powershell
   Resolve-DnsName httpbin.org
   ```
   Verify all returned IPv4/IPv6 addresses are public unicast and construct the single-entry `MONITORING_LIVE_GRANTS_JSON` array (never commit this JSON).
4. In a clean shell (no proxy/CA env vars), set the required variables and invoke the compiled standalone runner for at most `5` checks:
   ```powershell
   $env:DATABASE_URL = "postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/api_monitoring_db?schema=live_mvp_qa"
   $env:MONITORING_LIVE_EGRESS = "restricted"
   $env:MONITORING_LIVE_GRANTS_JSON = '[{"monitorId":"<MONITOR_ID>","userId":"<USER_ID>","url":"https://httpbin.org/status/200","method":"GET","addresses":["<PUBLIC_IP>"]}]'
   node backend/dist/monitoring/live-mvp-runner.js --confirm-approved-target --max-checks 5
   ```
5. Observe output: verify only fixed status/category lines appear (no URLs, IPs, credentials, or response bodies) and that the process exits cleanly with code `0` after 5 checks (or immediately on `Ctrl+C`).
6. Open Day 08 `/analytics` and `/monitors/:id/analytics` (`source=LIVE`) against `live_mvp_qa`: confirm observed status/latency values, `UNATTESTED` provenance disclaimer, empty `SIMULATED` and `UNKNOWN` tabs, and no URL exposure.
7. Clear the temporary shell environment variables afterwards and verify `public` remains untouched.

## 7. Remaining risks & troubleshooting notes

- **AWS IP rotation:** `httpbin.org` runs behind cloud load balancers whose IPs can rotate. Static pinning fails closed with `Monitoring: DESTINATION_DENIED`—do **not** weaken `publicAddress()` or IP pinning to bypass it.
- **`resolve6()` error handling:** [`live-transport.ts`](../backend/src/monitoring/live-transport.ts) tolerates only `ENODATA` on `AAAA` lookup errors. Some ISP/local resolvers return `ENOTFOUND` or `SERVFAIL`, which fails closed as `DESTINATION_DENIED`.
- **Single-host development environment:** No OS-level egress firewall verification is present on local Windows development machines.
- **Public schema drift:** Local `api_monitoring_db`'s `public` schema still lacks `20261223090000_add_check_source` (from prior inspection). Keep using disposable schemas until migration of `public` is explicitly approved.
- **Deferred backend lint:** Backend ESLint remains unconfigured (tracked in [`TECHNICAL_DEBT.md`](TECHNICAL_DEBT.md)).

## 8. Configurable Multi-Target Local Mode (`--configurable`)

The standalone runner also supports multiple independently approved HTTPS targets without changing `app.ts`, `server.ts`, `env.ts`, or [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md):

- Pass `--configurable --confirm-approved-target --max-checks <1..50>` (default `5`).
- Supply **both** explicit operator controls in the shell (neither is loaded from `.env`):
  1. `MONITORING_LIVE_ALLOWED_TARGETS_JSON` — strict JSON array of `1..20` exact `{ "url": "https://host/path", "method": "GET" | "HEAD" }` entries (duplicates, wildcards, HTTP, explicit ports, credentials, query strings, fragments, and non-canonical root URLs without a trailing `/` are rejected).
  2. `MONITORING_LIVE_GRANTS_JSON` — strict JSON array of exact `{ monitorId, userId, url, method, addresses }` grants matching an approved `(url, method)` pair from list 1.
- **Arbitrary user-entered URLs are never polled automatically:** Monitors created via `POST /api/monitors` that are not explicitly listed in both arrays are ignored by the runner.
- **All-or-nothing startup validation:** Every granted monitor must exist in PostgreSQL, match its owner/URL/method, have `isActive = true`, and have `interval >= 60` seconds; otherwise the runner exits with `MVP_TARGET_MISMATCH` before polling.
- **Bounds preserved:** Same shared single-instance PostgreSQL advisory lock (`live-mvp-runner:local`), `>= 60 s` interval floor, `>= 60 s` failure backoff floor, `<= 5000 ms` timeout, `GLOBAL_LIMIT = 4`, `ACCOUNT_LIMIT = 2`, 1 active job per hostname, DNS pinning, public IPv4/IPv6 checks, TLS verification, `agent: false`, redirect refusal, `response.destroy()`, sanitized logs, and `UNATTESTED` Day 08 analytics provenance.

### Observed HTTPBin 5-check smoke test (`live_mvp_qa`, 2026-12-24)

- **Attempted / persisted:** `5 / 5` `LIVE` checks (`200 UP`, latencies `2121–2758 ms`, `avgMs = 2277.4`, `p95Ms = 2649.8`, consecutive gaps `64.5–65.7 s`, `stale = 0`, `failedOrDenied = 0`, clean exit `0`).
- **Analytics:** `observedSuccessRate = 100`, `isLowSample = true`, `attestationStatus = "UNATTESTED"`, `SIMULATED` and `UNKNOWN` empty (`0`), `Cache-Control: no-store`, `url` omitted from projections.
- **Note:** This validates a bounded local workstation run only—not production readiness or OS-level egress isolation.

### Preparing a multi-target local demo (example with `https://www.nextrolabs.com/`)

1. Use a fresh migrated disposable schema (e.g., `demo_mvp_qa`) with the normal backend running `MONITORING_MODE=off` and the frontend pointing at that API.
2. Register a dedicated demo account in the browser and create monitors through the UI (use the **canonical trailing slash** for root URLs, e.g., `https://www.nextrolabs.com/`, `method = GET`, `interval = 60`, `timeout = 5000`, `expectedStatus = 200`). Record the `userId` and `monitorId` values.
3. Inspect public DNS records manually right before running (`Resolve-DnsName <hostname>`), verifying every returned `A`/`AAAA` address is public unicast.
4. Set `DATABASE_URL` (with `?schema=demo_mvp_qa`), `MONITORING_LIVE_EGRESS=restricted`, `MONITORING_LIVE_ALLOWED_TARGETS_JSON`, and `MONITORING_LIVE_GRANTS_JSON` in a clean PowerShell window (no proxy/CA overrides).
5. Run with explicit bounds (e.g., 2 targets × 3 checks = `6`):
   ```powershell
   node backend/dist/monitoring/live-mvp-runner.js --configurable --confirm-approved-target --max-checks 6
   ```
6. Open `/analytics` and `/monitors/:id/analytics` (`LIVE` tab) in the browser to demonstrate real observed `LIVE` data alongside the `UNATTESTED` provenance banner and separated `SIMULATED`/`UNKNOWN` views.
