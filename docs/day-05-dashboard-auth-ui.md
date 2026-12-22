# Day 05 — Dashboard and authentication UI

The overview presents the current account, configured monitor count, five most recent monitor configurations, and platform and database health. It supports mobile navigation, keyboard operation, and independent loading, empty, unavailable, and retry states. Monitor edits and measurement and reporting views belong to later milestones.

| Route | Access |
| --- | --- |
| `/` | Redirects according to the current session |
| `/login` and `/register` | Signed out |
| `/dashboard` | Verified session |
| Unrecognized path | Not-found page |

## Data and session

- Sign-in stages the login token, calls `GET /api/auth/me`, and commits the token and profile to memory after verification. Registration redirects to sign-in. Reloading the page requires signing in again.
- The API client validates its public configured origin and the fields used by the UI. Bearer headers are limited to the current profile and monitor requests, and redirects are disabled.
- The dashboard sends one bounded request to `GET /api/monitors?page=1&limit=5`. It uses `pagination.total` for the configured count and labels each row's stored status and activity. The database duration is the database probe time.
- Logout, expiry, and protected `401` clear the current session and cancel requests. A late response cannot change a newer session. Network failures and 5xx responses offer retries.

## Verification

From `frontend`, configure `VITE_API_BASE_URL` in `.env.local` for development. Run `npm run lint`, `npm run build`, and `npm test` after installing the Playwright Chromium shell. The browser suite intercepts only local fixture requests on an isolated origin and uses synthetic values. It does not save screenshots, traces, video, or browser auth state.

For a live manual check, use two disposable accounts and monitors created through the existing Day 04 API. Confirm that the overview shows each account's own records, then check sign-out, page reload, retries, and keyboard navigation at mobile and desktop widths. Use the current backend CORS origin `http://127.0.0.1:3000`. A static production host must serve the SPA entry point for direct links such as `/dashboard`.
