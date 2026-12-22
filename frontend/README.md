# Frontend

The React, TypeScript, and Vite app provides sign-in, registration, a protected overview, and a not-found page. The overview uses the existing account, monitor, platform health, and database health APIs.

From this directory, run `npm ci` and copy `.env.example` to `.env.local` if it does not already exist. Set `VITE_API_BASE_URL` to the public origin of the backend, then run `npm run dev`. Use `http://127.0.0.1:3000`, the frontend origin allowed by the backend's local CORS configuration. Start the backend separately.

- `npm run build` type-checks and bundles the frontend.
- `npm run lint` runs ESLint.
- `npm test` runs the isolated Playwright suite. Run `npx playwright install --only-shell chromium` first, or set `PLAYWRIGHT_CHANNEL=chrome` in the test environment to use installed Google Chrome.
- `npm run preview` serves the built bundle for local checks.

The API URL is public build-time configuration. Access tokens stay in the current page's memory, so refreshing requires signing in again. Follow the [root setup guide](../README.md#local-setup) for database setup and the [Day 05 guide](../docs/day-05-dashboard-auth-ui.md) for browser checks and deployment notes.
