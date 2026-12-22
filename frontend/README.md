# Frontend

The React, TypeScript, and Vite app currently shows API and database health. Dashboard, authentication, and monitor management screens are planned.

From this directory, run `npm ci` and then `npm run dev`. Vite listens on `http://127.0.0.1:3000`. Start the backend separately at `http://127.0.0.1:5000` for health requests to succeed.

- `npm run build` type-checks and bundles the frontend.
- `npm run lint` runs ESLint. See the [technical debt register](../docs/TECHNICAL_DEBT.md) for the two existing failures.
- `npm run preview` serves the built bundle for local checks.

The public API base URL in [the example environment file](.env.example) is reserved for future use. Follow the [root setup guide](../README.md#local-setup) for database and backend setup, and see [frontend agent instructions](AGENTS.md) for UI conventions.
