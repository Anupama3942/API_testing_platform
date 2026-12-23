# Changelog

## Unreleased

- Hardened Day 07 scheduling and bounded monitor write coordination. Added durable result provenance, source labels, and fail-closed simulation on verified disposable PostgreSQL.

- Added a default-disabled scheduler, operator-approved simulated checks, and atomic status and check history persistence. Live outbound transport remains disabled.

- Added the protected Monitor Management workspace with configuration CRUD, activity controls, server-side search and pagination, and confirmed dashboard refresh. Added responsive overview cards and password visibility controls.

- Added light-theme registration, sign-in, protected overview, and not-found screens. The overview reads real account, monitor, and health data. Access tokens remain in memory.

- Repository foundation with project documentation, agent guidance, and CI configuration. GitHub-hosted verification is pending a workflow run.
- Scoped Vite DevTools to the development server so production builds produce artifacts and exit.
- Pinned Prisma CLI and Client to 6.19.3 and scoped Effect and DeepmergeTS security overrides to Prisma’s configuration package. See [ADR 0002](docs/adr/0002-prisma-dependency-security-remediation.md).
- Require a valid expiry and UUID subject on protected requests, reject tokens for deleted accounts, and send `Cache-Control: no-store` on auth and monitor responses.

## University MVP baseline — Days 01–04

- Day 01 introduced project setup and the health API and frontend health view.
- Day 02 added the PostgreSQL schema and initial Prisma migration.
- Day 03 added registration, login, JWT authentication, and the authenticated profile endpoint.
- Day 04 added authenticated, owner-scoped monitor creation, listing, retrieval, updates, and deletion. The backend integration suite covers these operations against local PostgreSQL. See the [Day 04 guide](docs/day-04-monitor-management.md).
