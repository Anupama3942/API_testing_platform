# ADR 0002 — Prisma dependency security remediation

## Status

Accepted for the university MVP after the isolated experiment. Hosted Linux CI verification is required before merge or deployment.

## Context

At baseline `7f6cfbb`, the backend locked Prisma CLI and Client at 6.19.0. Both `npm audit` and `npm audit --omit=dev` reported four high-severity package entries, representing three advisories and two propagated entries:

- `deepmerge-ts@7.1.5` was affected by [GHSA-ggr8-5vv4-36mx](https://github.com/advisories/GHSA-ggr8-5vv4-36mx).
- `effect@3.18.4` was affected by [GHSA-38f7-945m-qr2g](https://github.com/advisories/GHSA-38f7-945m-qr2g) and [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw).
- `prisma` and `@prisma/config` inherited the findings. The CLI is a development dependency that can also be present through the Client's optional peer, so omitting development dependencies still showed the chain.

The [original stack decision](0001-technology-stack.md) remains in effect.

## Decision

Pin both `prisma` and `@prisma/client` to exactly `6.19.3`. Override `effect` to `3.22.6` and `deepmerge-ts` to `8.0.3` only under `@prisma/config@6.19.3`. The upstream Prisma patch alone pins `effect@3.21.0` and `deepmerge-ts@7.1.5`, which leave advisories unresolved.

Scope the overrides to the config package version that uses them. Adding a redundant outer `prisma@6.19.3` selector resolved the patched leaves in the lockfile but failed `npm ci` under npm 10.9.3. The approved config-only selector passed clean installation. The root package manifest and lockfile travel together. The Prisma schema, migrations, and blocking audit policy remain unchanged.

## Compatibility and experiment results

The overrides leave Prisma's exact upstream pins, and DeepmergeTS crosses a major version. This puts compatibility risk in Prisma CLI configuration loading and tooling. Keep explicit client generation before build, tests, or startup with a fresh install. The production-only experiment initially had a client stub and started successfully after explicit generation.

On Windows with Node.js 22.19.0 and npm 10.9.3, clean installs with and without development dependencies passed. The CLI located the expected config, schema, and migration directory. Client generation, validation, strict TypeScript build, and the existing migration on disposable PostgreSQL 18.6 passed. All 12 integration tests passed, including authorization, concurrent updates, and deletion cascades. The compiled backend passed health, authentication, and owned monitor probes with production-only dependencies. Both audit modes reported zero vulnerabilities.

The experiment also resolved the identical lockfile for Linux x64/glibc with lifecycle scripts disabled. That checks package selection. The hosted Linux job must still verify native Prisma engine installation, client generation, validation, build, migrations, integration tests, and the audit gate.

## Review and rollback

Reassess the overrides when upgrading Prisma, when upstream config pins patched versions, when a new advisory affects either leaf, or when clean installation, config loading, or hosted CI starts failing. Remove an override only after confirming the replacement tree contains no affected version and repeating both audit modes, the build, migration and integration checks, and the hosted Linux run.

If rollback is required, restore both backend dependency files from the same known-good revision, run `npm ci`, explicitly regenerate Prisma Client, and rerun verification. Rolling back to `7f6cfbb` reintroduces the four baseline audit entries; keep the security gate blocking and review any release decision separately. The dependency patch needs no database rollback because it changes neither schema nor migrations.
