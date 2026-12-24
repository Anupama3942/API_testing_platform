# API Monitoring Platform

A personal university MVP for managing and, in later milestones, monitoring API endpoints you own or have explicit permission to monitor. The project uses a React frontend, an Express REST API, and PostgreSQL.

## Current status

Days 01–08 provide authentication, Monitor Management, controlled monitoring, and provenance-separated analytics. Day 10 adds read-only incident lists and details, derived atomically from consecutive checks. Ordinary deployments keep monitoring off, and deployable LIVE monitoring remains unavailable. See the [incident API contract](docs/API_SPECIFICATION.md#incident-management), [architecture](docs/ARCHITECTURE.md), [roadmap](docs/DEVELOPMENT_ROADMAP.md), and [testing strategy](docs/TESTING_STRATEGY.md).

Real outbound checks remain gated. Incident notifications are planned; this is a local MVP and incident records are observations, not outage or SLA attestations.

## Stack and architecture

React, TypeScript, and Vite run in the browser. Node.js and Express serve the REST API. Zod validates inputs, bcryptjs hashes passwords, and JWTs authenticate protected routes. Prisma 6.19.3 connects the API to PostgreSQL. Frontend and backend each have their own lockfile and commands. See the [architecture diagrams](docs/ARCHITECTURE.md), [stack decision](docs/adr/0001-technology-stack.md), and [Prisma dependency remediation](docs/adr/0002-prisma-dependency-security-remediation.md).

## Local setup

Use Git, npm, a current Node.js 22 LTS release (at least 22.13), PowerShell, and a local PostgreSQL server. The development and CI baseline uses PostgreSQL 18. Run from the repository root.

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

Fill in the local values in `backend/.env`. Use local databases and a unique, randomly generated JWT signing secret of at least 64 characters. Keep the signing secret and database credentials out of source, screenshots, and logs.

| Variable | Purpose |
| --- | --- |
| `PORT` | API port. The health UI currently expects `5000`. |
| `DATABASE_URL` | Connection to the development or dedicated test database. |
| `SHADOW_DATABASE_URL` | Connection to a separate database for Prisma development migration checks. |
| `JWT_SECRET` | Server-only signing secret. |
| `JWT_EXPIRES_IN` | Access token lifetime. Supported values are `15m`, `30m`, and `1h`. |
| `MONITORING_MODE` | Use `off`, the default. `simulated` requires [verified disposable PostgreSQL and operator grants](docs/DEPLOYMENT.md#simulation-database-boundary). |
| `VITE_API_BASE_URL` | Public API origin in `frontend/.env.local`. The example points to `http://127.0.0.1:5000`. Restart Vite or rebuild to apply changes. |

For Phase 02 verification, use dedicated disposable application and shadow databases. Apply checked-in migrations following the [deployment guide](docs/DEPLOYMENT.md#provenance-migration).

```powershell
Push-Location backend
npx prisma generate
npx prisma validate
npx prisma migrate deploy
Pop-Location
```

Open two terminals. Run `npm run dev` from `backend` and `frontend` respectively. Open `http://127.0.0.1:3000` in the browser. The API defaults to `http://127.0.0.1:5000`, and the CORS policy expects the frontend origin above.

Register or sign in to open the overview. Refreshing the page requires signing in again because the frontend keeps access tokens in memory only.

| Location | Command | Purpose |
| --- | --- | --- |
| `backend` | `npm run build` | Run `npx prisma generate` after installing dependencies, then build the API before using `npm start`. |
| `backend` | `npm test` | Run the integration suite against a migrated, isolated loopback PostgreSQL database. |
| `frontend` | `npm run build` | Type-check and build the UI. |
| `frontend` | `npm run lint` | Run ESLint. |
| `frontend` | `npm test` | Run the Chromium browser suite after `npx playwright install --only-shell chromium`. |

The integration suite starts its own loopback server, creates unique test accounts, and removes those fixtures. See the [Day 04 guide](docs/day-04-monitor-management.md) for manual API checks and the [testing strategy](docs/TESTING_STRATEGY.md) for test database setup.

## Roadmap and security

The [14-day roadmap](docs/DEVELOPMENT_ROADMAP.md) covers the dashboard, monitor UI, monitoring engine, analytics, incidents, notifications, hardening, deployment, and final presentation. The current API stores URLs without contacting them. Outbound monitoring requires destination controls and operational safeguards before enablement. Deleting an owned monitor also deletes its checks and incidents. See the [security design](docs/SECURITY_DESIGN.md) and [contribution guide](CONTRIBUTING.md).
