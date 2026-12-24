# Persistent Windows-Local MVP Guide — NextroAPI

> **Security boundary:** This setup runs the deployable API server strictly in `MONITORING_MODE=off` per [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md). Real HTTPS checks execute only when you **manually** run one bounded session of the existing standalone runner (`backend/dist/monitoring/live-mvp-runner.js`). Results are labeled **`UNATTESTED`** because a Windows workstation does not provide an independently verified default-deny OS egress firewall.

## 1. Environment layout

| Component | Location / Endpoint | Notes |
|---|---|---|
| PostgreSQL schema | `nextroapi_local_mvp` (in `api_monitoring_db`) | Dedicated non-`public` schema; all 5 tracked Prisma migrations applied. Existing `public` and QA schemas are never modified. |
| Express API (`MONITORING_MODE=off`) | `http://127.0.0.1:5080` | Launched by `scripts/local-mvp-api.mjs`; reads `backend/.env` in memory and forces `schema=nextroapi_local_mvp`. |
| React/Vite UI (same-origin proxy) | `http://127.0.0.1:3008` | Proxies `/api/*` to `127.0.0.1:5080` so loopback CORS stays unchanged. |
| Runtime logs, dist & PIDs | `%LOCALAPPDATA%\NextroAPI\local-mvp\` | Kept outside the Git working tree; never commit logs or credentials. |

No infinite loops, background monitoring daemons, Task Scheduler jobs, or automatic runner restarts are created.

## 2. Prerequisites

- PostgreSQL running on `127.0.0.1:5432` with `backend/.env` containing valid local `DATABASE_URL` and `JWT_SECRET` (never committed).
- Dependencies installed in `backend/` and `frontend/`.
- Ports `5080` and `3008` available (override with `-ApiPort` / `-FrontendPort`).

## 3. Start and stop the persistent local MVP

From the repository root in Windows PowerShell:

```powershell
# Build and start API (5080) + UI (3008) in the background
.\scripts\start-local-mvp.ps1

# Reuse existing builds for a quick restart
.\scripts\start-local-mvp.ps1 -SkipBuild

# Stop only the Local MVP API and UI processes (PostgreSQL data is preserved)
.\scripts\stop-local-mvp.ps1
```

Open **`http://127.0.0.1:3008`** in your browser:
- Register or sign in (`/register`, `/login`).
- Configure approved monitors (`/monitors`) using canonical public HTTPS URLs (e.g., `https://nextrolabs.com/` with trailing slash), `GET`, interval `>= 60` seconds, timeout `5000` ms, expected status `200`.
- View analytics (`/analytics`), incidents (`/incidents`), notifications (`/notifications`), and alert preferences (`/settings/notifications`).

## 4. Manually initiate a bounded LIVE monitoring session

1. Verify current public DNS addresses right before each session (confirm every A/AAAA record is public unicast):
   ```powershell
   Resolve-DnsName httpbin.org
   Resolve-DnsName nextrolabs.com
   ```
2. Supply exact approved targets and grants (matching the monitor's exact `id`, `userId`, `url`, `method`, and freshly inspected public IPs). **Do not commit grants JSON files.**
   ```powershell
   $allowedTargets = '[{"url":"https://httpbin.org/status/200","method":"GET"},{"url":"https://nextrolabs.com/","method":"GET"}]'
   $grants = '[{"monitorId":"<HTTPBIN_ID>","userId":"<USER_ID>","url":"https://httpbin.org/status/200","method":"GET","addresses":["<PUBLIC_IP>"]},{"monitorId":"<NEXTRO_ID>","userId":"<USER_ID>","url":"https://nextrolabs.com/","method":"GET","addresses":["<PUBLIC_IP>"]}]'

   .\scripts\run-live-session.ps1 `
     -ConfirmApprovedTarget `
     -AllowedTargetsJson $allowedTargets `
     -GrantsJson $grants `
     -MaxChecks 4
   ```
3. The runner acquires its single-instance PostgreSQL advisory lock, runs at most `-MaxChecks` (`1..50`) checks at `>= 60 s` intervals with `<= 5000 ms` timeout, refuses redirects, discards response bodies, logs only sanitized categories, and exits cleanly.
4. Refresh `/analytics` (`Live (recorded)` tab) to inspect persisted check history, observed success rate, and latency percentiles with the `UNATTESTED` provenance notice.

## 5. Applying future migrations to `nextroapi_local_mvp`

Always verify the schema before migrating:

```powershell
Push-Location backend
# Run the Day 10 duplicate-OPEN preflight before migrating any DB older than Day 10.
$env:DATABASE_URL = "postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/api_monitoring_db?schema=nextroapi_local_mvp"
npx prisma migrate status
npx prisma migrate deploy
Remove-Item Env:DATABASE_URL
Pop-Location
```

## 6. Remaining blockers for unattended continuous production monitoring

1. **Default-deny network egress isolation:** Dedicated worker host/VPC firewall allowing only trusted DNS, PostgreSQL, and TCP `443` to approved public IPs (verified with live allow/deny probes).
2. **ADR 0004 activation & continuous worker:** Separate owner sign-off after independent security review; dedicated long-running worker entrypoint (current runner is intentionally bounded at `<= 50` checks).
3. **Production hosting & database:** Managed PostgreSQL over TLS with single fenced primary, automated backups/restore test, HTTPS reverse proxy, env-driven `CORS_ORIGIN` & `BIND_HOST`, and retention policy for growing check history.
4. **Dynamic target policy:** Current static IP pinning fails closed on CDN/ELB rotation and non-`ENODATA` IPv6 errors; self-service URLs require domain-ownership verification and dynamic DNS-rebinding-safe pinning.
