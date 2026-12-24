# API Monitoring Platform

A security-first, multi-tenant API monitoring platform MVP built with React, TypeScript, Express, Prisma, and PostgreSQL. Authenticated users can manage authorized API monitors, inspect provenance-separated check history and analytics, track incident lifecycles, read in-app notifications, and configure alert preferences.

> **Security & Provenance Notice:** Deployable `MONITORING_MODE=live` and continuous unattended worker mode (`--mode gated-live`) remain **disabled in code** under [ADR 0004](docs/adr/0004-bounded-live-dispatch-authorization.md). Real outbound HTTPS checks currently run only through the bounded, operator-approved local runner and are labeled `UNATTESTED` until independent network egress isolation and sign-off are complete. `SIMULATED` and `UNKNOWN` checks are strictly separated from `LIVE` metrics and never imply real-world uptime or SLA compliance.

## Verified Feature Set

| Area | Status | Notes |
| --- | --- | --- |
| Authentication & tenant isolation (Days 01–04) | Implemented | bcryptjs password hashes, JWT access tokens (in-memory only in browser), deleted-account guard, `Cache-Control: no-store`, indistinguishable `404` ownership checks |
| Monitor management CRUD (Days 04–06) | Implemented | HTTPS URL/method validation, configurable interval (`>= 60s`), timeout (`<= 5000ms`), expected HTTP status, safe config-reset behavior |
| Controlled monitoring & SSRF defenses (Day 07) | Implemented | Public IPv4/IPv6 checks, DNS pinning, redirect refusal, proxy/TLS override rejection, bounded transactions, uncertain-write quarantine |
| Analytics & check history (Day 08) | Implemented | `24h` / `7d` / `30d` windows, observed check success rate, average/percentile latency, responsive trend chart + accessible data table, strict `LIVE` / `SIMULATED` / `UNKNOWN` separation |
| Bounded local LIVE runner (Day 09) | Implemented (local-only) | Standalone, non-deployable CLI requiring explicit operator grants and confirmation flags; never imported by `app.ts` or `server.ts` |
| Incident management (Day 10) | Implemented | Atomic `OPEN` after 2 consecutive qualifying `DOWN` checks and `RESOLVED` after 2 consecutive qualifying `UP` checks, provenance-isolated, paginated API & UI |
| In-app notifications (Day 11) | Implemented | Atomic exactly-once `INCIDENT_OPENED` / `INCIDENT_RESOLVED` notifications, bell unread counter, history page, idempotent mark-as-read |
| Notification preferences (Day 12) | Implemented | Independent `incidentOpenedEnabled` and `incidentResolvedEnabled` toggles applied to future events only without modifying history |
| Automatic monitoring worker (Phases 1–3) | Foundation ready (LIVE gated) | Dedicated standalone worker CLI (`worker-entrypoint.ts`), lifecycle/heartbeat state machine, PostgreSQL session advisory lease, DB-backed `monitoring_grants` with immediate revocation, redacted JSON logger, loopback-only `/health` & `/ready`, operator `grant-cli.ts`, non-root Dockerfiles, Linux egress probe script |

## Architecture Overview

```mermaid
flowchart LR
    Browser["React + Vite Dashboard"] -->|HTTPS / Loopback Proxy| API["Express API (MONITORING_MODE=off)"]
    API -->|Prisma + Bounded Tx| DB[("PostgreSQL (6 Migrations)")]

    subgraph WorkerPlane["Isolated Worker Plane (Unattended LIVE Gated)"]
        Worker["Standalone Worker CLI (non-root)"]
        Lease["PG Advisory Lease"]
        Health["Loopback /health & /ready"]
        Worker --- Lease
        Worker --- Health
    end

    Worker -->|Grant Refresh + Checks + Incidents + Notifications| DB
    GrantCLI["Operator Grant CLI (--confirm)"] -->|Validated Public DNS + Exact Binding| DB
    Worker -.->|Gated by ADR 0004 & Default-Deny Egress| Targets["Approved Public HTTPS APIs"]
```

### Worker Lifecycle

```mermaid
stateDiagram-v2
    [*] --> STARTING
    STARTING --> READY: Lease acquired + DB grants loaded
    READY --> DEGRADED: Quarantine active / scan failures / lease check error
    DEGRADED --> READY: Health checks recover
    READY --> STOPPING: SIGINT / SIGTERM / lease lost
    DEGRADED --> STOPPING: SIGINT / SIGTERM / lease lost
    STOPPING --> STOPPED: In-flight drained + DB closed + lease released
    STOPPED --> [*]
```

## Stack

- **Frontend:** React, TypeScript, Vite, ESLint, Playwright (Chromium)
- **Backend:** Node.js 22 LTS, Express 5, TypeScript 7, Prisma ORM 6.19.3, PostgreSQL 18, Zod, bcryptjs, JWT
- **Containers & Ops:** Multi-stage non-root `node:22-bookworm-slim` Dockerfiles (`Dockerfile.api`, `Dockerfile.worker`), GitHub Actions CI, redacted Linux egress verification script

## Local Setup & Demonstration

Use Git, npm, Node.js 22 LTS (at least 22.13), PowerShell, and a local PostgreSQL server (CI baseline: PostgreSQL 18).

```powershell
Push-Location backend
npm ci
if (-not (Test-Path -LiteralPath '.env')) {
    Copy-Item -LiteralPath '.env.example' -Destination '.env'
}
Pop-Location

Push-Location frontend
npm ci
if (-not (Test-Path -LiteralPath '.env.local')) {
    Copy-Item -LiteralPath '.env.example' -Destination '.env.local'
}
Pop-Location
```

Fill in `backend/.env` with local database URLs and a randomly generated `JWT_SECRET` of at least 64 characters. Keep secrets out of Git, logs, and screenshots.

| Variable | Purpose |
| --- | --- |
| `PORT` | API port (defaults to `5000`, bound strictly to `127.0.0.1`). |
| `DATABASE_URL` | PostgreSQL connection URL (use a non-public disposable schema for tests/QA). |
| `SHADOW_DATABASE_URL` | Separate shadow database for Prisma migration checks. |
| `JWT_SECRET` | Server-only signing secret (`>= 64` chars). |
| `JWT_EXPIRES_IN` | Access token lifetime (`15m`, `30m`, or `1h`). |
| `MONITORING_MODE` | `off` (default). `simulated` requires [isolated disposable PostgreSQL and grants](docs/DEPLOYMENT.md#simulation-database-boundary). `live` is rejected on startup. |
| `VITE_API_BASE_URL` | Public API origin in `frontend/.env.local` (defaults to `http://127.0.0.1:5000`). |

### Apply Migrations & Run Locally

```powershell
Push-Location backend
npx prisma generate
npx prisma validate
npx prisma migrate deploy
Pop-Location
```

Run `npm run dev` in `backend` and `frontend` in separate terminals, then open `http://127.0.0.1:3000`. For the persistent Windows-local MVP demo with isolated `nextroapi_local_mvp` schema, see [LOCAL_MVP_GUIDE.md](docs/LOCAL_MVP_GUIDE.md).

## Provenance: SIMULATED vs LIVE

| Check Source | Meaning | Shown as Real Uptime? |
| --- | --- | --- |
| `SIMULATED` | Produced by controlled offline/mocked fixtures or the standalone worker in `--mode simulated` | **No** — always labeled neutral/simulated |
| `UNKNOWN` | Legacy checks recorded before provenance tracking | **No** — excluded from `LIVE` and `SIMULATED` aggregates |
| `LIVE` | Produced only by an operator-authorized real HTTPS session via the bounded local runner | **Observed only (`UNATTESTED`)** — never claims continuous availability or SLA compliance |

## Commands & Tooling

| Location | Command | Purpose |
| --- | --- | --- |
| `backend` | `npm run build` | Compile TypeScript to `dist/`. |
| `backend` | `npm run typecheck` | Run strict `tsc --noEmit`. |
| `backend` | `npm run lint` | Run ESLint on backend JS/MJS config (`typescript-eslint` pending TS 7 support; see [TECHNICAL_DEBT.md](docs/TECHNICAL_DEBT.md)). |
| `backend` | `npm test` | Run unit + PostgreSQL integration suite against a migrated, non-public disposable schema. |
| `backend` | `node dist/monitoring/grant-cli.js list` | Inspect operator-managed `monitoring_grants` (`create`/`revoke` require `--confirm`). |
| `backend` | `docker build -f Dockerfile.api -t nextroapi-api .` | Build isolated non-root API container image. |
| `backend` | `docker build -f Dockerfile.worker -t nextroapi-worker .` | Build isolated non-root Worker container image. |
| `frontend` | `npm run build` | Type-check and build production bundle. |
| `frontend` | `npm run lint` | Run ESLint across React/TypeScript sources. |
| `frontend` | `npm test` | Run Playwright Chromium test suite. |
| repo root | `bash scripts/verify-worker-egress.sh --dry-run` | Preview Linux egress isolation probes without opening sockets. |

## Documentation

- [LinkedIn Demo Checklist](docs/LINKEDIN_DEMO_CHECKLIST.md)
- [Worker Egress & Isolation](docs/WORKER_EGRESS_AND_ISOLATION.md)
- [Check-History Retention Design](docs/CHECK_HISTORY_RETENTION.md)
- [Persistent Local MVP Guide](docs/LOCAL_MVP_GUIDE.md)
- [Architecture](docs/ARCHITECTURE.md) · [API Specification](docs/API_SPECIFICATION.md) · [Security Design](docs/SECURITY_DESIGN.md)
- [ADR 0004 — Bounded Live Dispatch Authorization](docs/adr/0004-bounded-live-dispatch-authorization.md)
- [Technical Debt Register](docs/TECHNICAL_DEBT.md) · [Testing Strategy](docs/TESTING_STRATEGY.md) · [Contributing](CONTRIBUTING.md)
