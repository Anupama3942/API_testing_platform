# Coding standards

- Follow the applicable `AGENTS.md` files and existing TypeScript project settings. Keep types at module boundaries and validate data from HTTP, form, and environment inputs.
- In Express, compose auth and rate limiting in routes, parse inputs with Zod, keep response mapping in controllers, and use services for database work. Keep public response fields intentional and preserve downstream contracts.
- Reuse the shared Prisma client and parameterized operations. Use owner conditions in the database query and a transaction when an update and its derived state must be consistent.
- In React, use semantic components, labeled controls, visible focus, responsive layout, typed API boundaries, and explicit loading, empty, error, and expired-session states.
- Tie tests to observable behavior and regressions. Use isolated fixtures and report the actual build, lint, and test outcomes. Use the [testing strategy](TESTING_STRATEGY.md) to choose checks.
- Keep formatting edits scoped. Follow [.editorconfig](../.editorconfig) and [.gitattributes](../.gitattributes) for touched files. Add an ADR when a durable design decision needs context and tradeoffs.
