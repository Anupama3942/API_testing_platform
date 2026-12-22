# Testing strategy

Implementation status is maintained in the [roadmap](DEVELOPMENT_ROADMAP.md). A build, test, or hosted CI job counts as verified only after that check actually runs.

## Current coverage

- **Backend:** `npm test` runs the checked-in HTTP integration suite using `tsx` and Node's test runner against local PostgreSQL. It covers authentication and health smoke checks, input validation, owner isolation, filtering and pagination, status transitions, concurrent edits, and deletion cascades.
- **Frontend:** `npm run build` type-checks and bundles the app, and `npm run lint` runs ESLint. There is currently no frontend test script.
- **Database:** `npx prisma generate` produces the client, `npx prisma validate` checks the schema, and `npx prisma migrate deploy` applies committed migrations to the explicitly configured database.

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
Pop-Location
```

The integration suite listens on an ephemeral loopback port and creates two unique accounts and their monitor fixtures. It cleans up its own records after the run. No database reset, live endpoint, or third-party API is required. The [Day 04 guide](day-04-monitor-management.md#local-testing) includes a manual Postman checklist.

## GitHub Actions

The [workflow](../.github/workflows/ci.yml) defines Node 22, lockfile installs, both builds, Prisma generation and validation, and backend integration tests with a fresh PostgreSQL 18 service. It applies the committed migration in that isolated database. The frontend job fails if its lint step fails. Separate dependency audit jobs block on high or critical advisories and report command errors. The workflow requires a GitHub-hosted run before any hosted result can be reported.

## Foundation verification record

Local verification on 2026-12-22 used Node.js 22.19.0. Both builds and Prisma Client 6.19.0 generation and validation passed. The committed migration applied to a fresh local PostgreSQL 18.6 instance, and all 12 integration tests passed there. The frontend lint command reported the two known hook errors. The backend audit reported four high-severity package entries, and the frontend audit reported zero. GitHub Actions execution remains pending.

In the frontend follow-up, both hook errors were resolved and frontend lint and build passed locally. See the [resolution](TECHNICAL_DEBT.md#resolved).
