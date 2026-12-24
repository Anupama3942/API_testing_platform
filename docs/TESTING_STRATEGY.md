# Testing strategy

Implementation status is maintained in the [roadmap](DEVELOPMENT_ROADMAP.md). A build, test, or hosted CI job counts as verified only after that check actually runs.

## Current coverage

- **Backend:** `npm test` runs HTTP integration, worker unit, and worker database integration suites using `tsx` and Node's test runner. It covers authentication, ownership, CRUD, scheduling, fixture authorization, cancellation, transaction rollback, and result reconciliation. Use disposable loopback PostgreSQL for integration suites.
- **Frontend:** `npm run build` and `npm run lint` check the frontend. `npm test` runs Playwright on desktop and 320 px viewports with isolated API responses. Coverage includes Day 05 authentication and overview behavior, monitor CRUD and filters, cancellation, ambiguous mutations, keyboard dialogs, and reflow at six widths.
- **Database:** `npx prisma generate` produces the client, `npx prisma validate` checks the schema, and `npx prisma migrate deploy` applies committed migrations to the explicitly configured database.
- **Incidents:** backend integration tests cover two-DOWN open and two-UP resolution, duplicate/stale outcomes, configuration reset, provenance isolation, owner-scoped `404`, redaction, pagination, and the database uniqueness constraint. Playwright covers filters, empty/error states, pagination, details, and unavailable routes at desktop and mobile widths.

## Local integration run

Use a dedicated, migrated loopback PostgreSQL database and a separate shadow database. Point the backend environment at those resources before running schema generation or the test suite. Keep real credentials in local configuration. Use the [README setup](../README.md#local-setup) and confirm the destination before applying migrations.

```powershell
Push-Location backend
npx prisma generate
npx prisma validate
npm run build
npm test
Pop-Location

Push-Location frontend
npm run build
npm run lint
npx playwright install --only-shell chromium
npm test
Pop-Location
```

The integration suite listens on an ephemeral loopback port and creates isolated fixtures under unique accounts, including an account deleted after login. It cleans up its own records after the run. Serial tests use temporary account-lookup doubles to count calls and simulate database failures, then restore them before later tests. No database reset, live endpoint, or third-party API is required. The [Day 04 guide](day-04-monitor-management.md#local-testing) includes a manual Postman checklist.

For Day 06 live browser acceptance, start a separate backend on a disposable PostgreSQL database and use a production frontend build configured for that instance. Keep live results separate from the controlled Playwright fixtures. The [Day 06 guide](day-06-monitor-management-ui.md#verification) lists the two-account flow.

Day 07 worker tests use injected clocks and canned transport outcomes. They exercise scheduling, authorization, lifecycle, and database persistence, with no requests to configured monitor destinations. [Day 07 verification](day-07-monitoring-engine.md#verification)

Run the real isolation suite separately after `npm run build` with `npx tsx --test tests/simulation-isolation.integration.test.ts`. Use an unprivileged Linux container without network connectivity and mount the independently provisioned PostgreSQL socket read-only. Initialize its test databases with `tests/simulation-isolation.fixture.sql`. Apply both application migrations and narrow application-table grants to `phase1_verified` and `phase1_reconnect`. Apply only the initial migration plus the same grants to `phase1_unmigrated`. The test harness receives the isolated role and run settings from the [deployment guide](DEPLOYMENT.md#simulation-database-boundary) and the disposable provisioner password through `PHASE2_PROVISIONER_PASSWORD` to exercise revocation. Keep that password out of the application process. Omit ordinary database settings from simulated startup.

Rehearse the migration on a separate populated disposable database with `psql -v verify=false -f tests/provenance-migration.fixture.sql` before applying the new migration and repeat with `verify=true` after. The fixture compares full legacy row snapshots except the added fields and tests cascades in a transaction that rolls back. Run the ordinary seed on a fresh disposable database to prove it produces configuration only. Mixed-source backend fixtures verify the exact `LIVE` predicate and an empty live data set.

Phase 02 local verification passed 53 backend tests, 12 isolated Linux tests, and 46 desktop and mobile browser cases. A fresh Prisma deployment and populated migration rehearsal passed. The ordinary seed created no checks on an empty database and preserved the original demo records on the populated rehearsal. Hosted CI verification is pending.

The additional final-review cases exercise authenticated unsafe proof grants and ownership, reconnect after a proof ACL change, lost acknowledgements for all three CRUD writes with monitoring off, and shutdown while a create or an uncertain write is still being drained.

The Day 07B backend suite covers default-off configuration, startup rejection of explicit live mode, exact operator grants, forbidden destinations, rebinding and peer mismatches, TLS rejection, redirects, GET and HEAD, deadlines, and sanitized failures using controlled DNS and socket fixtures. The Linux isolation suite checks that compiled live startup exits before attempting to bind or start a worker, that simulated startup still requires isolation, and that compiled startup defaults to off when the mode is omitted. PostgreSQL cases cover live-only scheduling history, atomic provenance writes, stale snapshots, owner boundaries, and source-filtered queries. The dispatch tests cover permit scope, single use, database time within the expiry budget, revocation before and after a decision, loss of authority and acknowledgement, cancellation, shutdown, and socket cleanup. Timed-out authorizations retain capacity until the underlying operations settle. [Release gate and future egress requirements](DEPLOYMENT.md#live-monitoring-egress)

The backend `pretest` step builds the current artifact for the startup fixtures. The five-second subprocess checks measure compiled startup and report only the spawn, Node readiness, and exit timings. Lost-acknowledgement tests hold the database fences behind a barrier, then release the writer for an explicit commit or rollback. A separate test provokes a PostgreSQL serialization conflict and verifies recovery on a fresh transaction.

The LIVE startup probe installs its scheduler sentinel when the entry point loads that module. It avoids preloading the scheduler ahead of the actual application initialization. Diagnostics distinguish spawn, probe readiness, application entry, rejection, process exit, pipe closure, and process close. Success requires the expected exit status and diagnostic within the original five-second budget. Cleanup terminates and reaps unfinished children and releases their pipe handles.

The single-conflict regression uses a fresh schema with its own enum and table definitions on the disposable database. It applies the existing migration SQL to that schema and removes it during test cleanup. This isolates the exact two-attempt assertion from predicate locks held by unrelated tests. A separate shared-database regression checks both edits and the production cap of three attempts per update without assuming an exact conflict count.

The monitor search test installs the controlled browser clock before mounting the page, so its initial empty-search timer can settle under the same clock. It checks the debounce callback at 299 and 300 ms while browser time is paused, then observes the intercepted Alpha request and held React loading state separately. The fixture keeps the Alpha response pending until Beta and the status and activity filters have applied.

The cancellation race uses a disposable per-test PostgreSQL schema so concurrent suites cannot create unrelated serializable predicate conflicts in its monitor table. A separate coordinated-write regression induces real PostgreSQL `40001` rollbacks, checks recovery within the existing three-attempt cap, and verifies that cap exhaustion leaves only the competing committed edits. The process coordination guard remains held across eligible retries; acknowledgement loss and other uncertain writes retain their existing quarantine coverage.

## GitHub Actions

The [workflow](../.github/workflows/ci.yml) uses Node 22 and lockfile installs. The backend job explicitly generates Prisma Client and validates the schema before the build and integration tests. It applies the committed migration to a fresh PostgreSQL 18 service. The frontend job runs the build, lint, and Chromium browser tests. Separate dependency audit jobs block on high or critical advisories and report command errors. The workflow requires a GitHub-hosted run before any hosted result can be reported.

## Day 05 verification record

- The frontend lockfile install, TypeScript build, and lint passed locally. Full and production-only frontend audit runs reported zero vulnerabilities.
- Playwright passed 18 checks against the production bundle in Chrome on Windows, including reflow at 320 px and contrast from rendered styles. The browser suite uses API fixtures.
- The existing migration and all 19 backend integration tests passed on a fresh, loopback-only PostgreSQL database. The live browser-to-backend check and GitHub-hosted workflow are pending.

## Foundation verification record

Local verification on 2026-12-22 used Node.js 22.19.0. Both builds and Prisma Client 6.19.0 generation and validation passed. The committed migration applied to a fresh local PostgreSQL 18.6 instance, and all 12 integration tests passed there. The frontend lint command reported the two known hook errors. The backend audit reported four high-severity package entries, and the frontend audit reported zero. GitHub Actions execution remains pending.

In the frontend follow-up, both hook errors were resolved and frontend lint and build passed locally. See the [resolution](TECHNICAL_DEBT.md#resolved).

## Prisma remediation experiment

The Prisma 6.19.3 experiment passed clean installs, explicit Client generation, validation, build, and all 12 integration tests on Windows with disposable PostgreSQL 18.6. Both audit modes reported zero vulnerabilities. The dependency-only install also passed compiled startup after explicit Client generation. Linux-targeted package resolution passed without executing Linux native engines. See [ADR 0002](adr/0002-prisma-dependency-security-remediation.md) for the test scope and hosted Linux CI requirement.

After applying the exact dependency files to `feature/monitor-management`, the Windows checkout passed `npm ci`, explicit generation, schema validation, and the backend build again. The committed migration applied to a new disposable PostgreSQL 18.6 instance and all 12 backend tests passed. `npm audit` and `npm audit --omit=dev` both exited successfully with zero vulnerabilities. Hosted Linux verification is pending.

## Day 08 verification record

Local verification on `feature/monitoring-analytics` (Windows, Node.js, PostgreSQL 18.6, Chrome via `PLAYWRIGHT_CHANNEL=chrome`):

- **Schema & audits:** `npx prisma validate` passed (no schema or migration changes). `npm audit --audit-level=high` reported `0` vulnerabilities in both `backend` and `frontend`.
- **Backend suite:** Executed in a freshly migrated temporary schema (`day08_final_ver_*`, dropped after completion; `public` remained untouched at `users: 3, monitors: 1, checks: 1`). Strict `tsc` build passed and `npm test` passed **122/122** tests (`0` fail, `0` cancelled, `0` skipped, `13.8 s`), including `analytics.unit.test.ts` (11), `analytics.integration.test.ts` (7), and all existing Day 04/07/07B suites (104, including compiled `MONITORING_MODE=live` rejection).
- **Multi-tenant query benchmark (200,000 rows, 4 tenants, `VACUUM ANALYZE`):** With owned `monitorId = ANY(...)` pushdown alongside the `monitors.userId` join, median warm end-to-end times were: Tenant A `overview 24h` `11.65 ms`, `overview 7d` `70.35 ms`, `overview 30d` (100k rows) `302.28 ms` (down from `711.18 ms`), Tenant B `overview 30d` (30k rows) `81.69 ms` (down from `822.88 ms`), single-monitor `30d` `85.67 ms`, check history `offset=10000` `16.44 ms`. Four parallel cross-tenant `overview 30d` calls fulfilled in `391.79 ms`; 4 parallel same-tenant Tenant A calls hit `503 MONITOR_BUSY` on 2 of 4 due to the existing exclusive owner read lock.
- **Frontend suite:** `npm run build` (`tsc -b && vite build`) passed in `129 ms`, `npm run lint` (`eslint .`) passed with zero errors/warnings, and Playwright passed **64/64** tests (`0` fail, `0` skipped, `27.6 s`) using isolated API fixtures (`auth-dashboard.spec.ts`: 18, `monitors.spec.ts`: 30, `analytics.spec.ts`: 16) across desktop (`1280×900`) and mobile (`320×780`), including contrast, `:focus-visible`, chart `null`-bucket gaps, and 6-width reflow (`320–1440 px`).
- **Real non-mocked browser-to-PostgreSQL integration check:** Executed against the compiled QA backend (`http://127.0.0.1:5050`, `schema=day08_manual_qa`, `MONITORING_MODE=off`) and production frontend (`http://127.0.0.1:3001`, `/api` proxied same-origin). **11/11** checks passed: `MONITORING_MODE=live` rejection, health probes, real register/login for two accounts, monitor create/edit/delete cascade, `84%` (`21/25`) observed success rate, strict `SIMULATED` (dashed stroke, `100%`) and `UNKNOWN` (`LEGACY_ERROR` masking) separation, `30d` 30-bucket chart table, check-history pagination and `status=DOWN` filter, simulated-only empty `LIVE` state, zero URL/diagnostic leaks, and indistinguishable cross-tenant `404` with `Cache-Control: no-store`. Ephemeral E2E accounts were removed afterward.
- **Blocked / pending:** Linux-only `tests/simulation-isolation.integration.test.ts`, backend ESLint (not yet configured), local `api_monitoring_db` `public` migration `20261223090000_add_check_source` (not applied), hosted GitHub Actions CI, screenshots, screen-reader audit, and owner manual QA acceptance via the [Day 08 manual QA guide](DAY08_MANUAL_QA_GUIDE.md).
