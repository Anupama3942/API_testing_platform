# Day 08 — Manual QA Guide (Windows PowerShell)

> **Important safety rules:**
> - Always keep `MONITORING_MODE=off` for manual QA. Deployable `MONITORING_MODE=live` is disabled and rejected at startup.
> - Use **only** the isolated PostgreSQL schema `day08_manual_qa`. Do **not** alter `api_monitoring_db`'s `public` schema or its existing records.
> - Never store real passwords, JWT secrets, or connection strings in tracked files, bug reports, or screenshots.
> - Synthetic `LIVE`-recorded test rows inserted in this guide exist purely to exercise the UI/API provenance filter—they are **not** real outbound checks or verified uptime.

---

## 1. Prerequisites

- Windows PowerShell
- Node.js 22+ and npm
- Google Chrome (or another modern Chromium/Edge browser)
- Local loopback PostgreSQL 18 running at `127.0.0.1:5432`
- Valid `backend/.env` configured for local loopback `DATABASE_URL` and a 64+ character `JWT_SECRET` (kept untracked)

---

## 2. Currently Active QA Environment (Prepared in Phase 5)

During Phase 5, the isolated QA stack was started without stopping any pre-existing user servers on ports `3000` / `5000`:

- **Database schema:** `day08_manual_qa` inside local `api_monitoring_db` (both migrations applied; `public` schema untouched at `users: 3, monitors: 1, checks: 1`; `day08_manual_qa` starts empty after E2E cleanup).
- **QA Backend URL:** `http://127.0.0.1:5050` (`MONITORING_MODE=off`, `schema=day08_manual_qa`, fresh registration limiter `0/5`).
- **QA Frontend URL:** `http://127.0.0.1:3001` (production `frontend/dist` with `/api/*` proxied same-origin to `http://127.0.0.1:5050`).

> **Why ports `3001` / `5050`?** Existing processes were already listening on `127.0.0.1:3000` (`PID 13776`), `127.0.0.1:5000` (`PID 22592`), and `:::3000` (`PID 30856`). Those processes were left untouched.

---

## 3. Browser URLs for Manual QA

| Page | URL (active isolated QA stack) | URL (standard stack if `3000`/`5000` are free) |
| --- | --- | --- |
| Register | `http://127.0.0.1:3001/register` | `http://127.0.0.1:3000/register` |
| Sign in | `http://127.0.0.1:3001/login` | `http://127.0.0.1:3000/login` |
| Overview | `http://127.0.0.1:3001/dashboard` | `http://127.0.0.1:3000/dashboard` |
| Monitors | `http://127.0.0.1:3001/monitors` | `http://127.0.0.1:3000/monitors` |
| Analytics overview | `http://127.0.0.1:3001/analytics` | `http://127.0.0.1:3000/analytics` |
| Monitor analytics | `http://127.0.0.1:3001/monitors/<MONITOR_UUID>/analytics` | `http://127.0.0.1:3000/monitors/<MONITOR_UUID>/analytics` |
| API health | `http://127.0.0.1:3001/api/health` | `http://127.0.0.1:5000/api/health` |
| DB health | `http://127.0.0.1:3001/api/health/database` | `http://127.0.0.1:5000/api/health/database` |

---

## 4. Reproducible Setup Commands (If Restarting Later)

### 4.1 Verify / create the isolated `day08_manual_qa` schema

```powershell
Push-Location backend
@'
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { Client } = require("pg");

const schema = "day08_manual_qa";
const env = Object.fromEntries(
  fs.readFileSync(".env", "utf8").split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
    })
);

(async () => {
  const baseUrl = new URL(env.DATABASE_URL);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname)) {
    throw new Error("Refusing non-loopback PostgreSQL server");
  }
  const c = new Client({ connectionString: baseUrl.toString() });
  await c.connect();
  await c.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await c.end();

  const qaUrl = new URL(baseUrl.toString());
  qaUrl.searchParams.set("schema", schema);
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    env: { ...process.env, ...env, DATABASE_URL: qaUrl.toString(), MONITORING_MODE: "off" },
    stdio: "inherit",
    shell: true,
  });
})();
'@ | node
Pop-Location
```

### 4.2 Standard startup (when ports `5000` and `3000` are free)

Terminal 1 — Backend (targets `day08_manual_qa` with `MONITORING_MODE=off`):

```powershell
Push-Location backend
npm run build
@'
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const env = Object.fromEntries(
  fs.readFileSync(".env", "utf8").split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
    })
);
const qaUrl = new URL(env.DATABASE_URL);
qaUrl.searchParams.set("schema", "day08_manual_qa");
spawn(process.execPath, ["dist/server.js"], {
  env: { ...process.env, ...env, PORT: "5000", DATABASE_URL: qaUrl.toString(), MONITORING_MODE: "off" },
  stdio: "inherit",
});
'@ | node
```

Terminal 2 — Frontend:

```powershell
Push-Location frontend
$env:VITE_API_BASE_URL = "http://127.0.0.1:5000"
npm run dev
```

*(If `3000`/`5000` are busy, build with `$env:VITE_API_BASE_URL = "http://127.0.0.1:3001"`, run the backend with `PORT: "5050"`, and serve `frontend/dist` with a local loopback static + `/api` proxy server on `127.0.0.1:3001`.)*

---

## 5. Safely Inserting Synthetic Test Checks (`day08_manual_qa` Only)

1. Open `/register`, create Account A (e.g. `qa-owner@example.test` with a password of your choice — do **not** reuse a real password), and sign in.
2. Go to **Monitors** → **New monitor** and create two monitors:
   - `Payments QA` (e.g. `https://example.test/payments-secret?token=qa-do-not-show`)
   - `Simulated Only QA` (e.g. `https://example.test/simulated`)
3. Optional: open `/register` in a private/incognito window, create Account B (`qa-other@example.test`), and create `Tenant B Monitor` for cross-tenant isolation testing.
4. Run this script to attach clearly labeled synthetic rows strictly inside `day08_manual_qa` (targets **your** `qa-owner@example.test` monitors only):

```powershell
Push-Location backend
@'
const fs = require("node:fs");
const { Client } = require("pg");

const ownerEmail = "qa-owner@example.test"; // Change if you registered another email.
const env = Object.fromEntries(
  fs.readFileSync(".env", "utf8").split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
    })
);

(async () => {
  const baseUrl = new URL(env.DATABASE_URL);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname)) {
    throw new Error("Refusing non-loopback PostgreSQL server");
  }
  const c = new Client({ connectionString: baseUrl.toString() });
  await c.connect();
  await c.query('SET search_path TO "day08_manual_qa"');
  const { rows } = await c.query(
    'SELECT id, name FROM monitors WHERE "userId" = (SELECT id FROM users WHERE email = $1)',
    [ownerEmail]
  );
  const monA = rows.find((r) => r.name === "Payments QA")?.id;
  const monB = rows.find((r) => r.name === "Simulated Only QA")?.id;
  if (!monA || !monB) throw new Error("Create Payments QA and Simulated Only QA first.");

  const now = Date.now();
  // 25 synthetic LIVE-recorded rows for UI testing ONLY (NOT real endpoint checks).
  for (let i = 0; i < 25; i++) {
    const ts = new Date(now - (i + 1) * 15 * 60_000).toISOString();
    if (i === 1) {
      await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'DOWN\',\'LIVE\',NULL,NULL,\'TIMEOUT\',($2::timestamptz AT TIME ZONE \'UTC\'))', [monA, ts]);
    } else if (i === 2) {
      await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'DOWN\',\'LIVE\',NULL,NULL,\'NETWORK_FAILURE\',($2::timestamptz AT TIME ZONE \'UTC\'))', [monA, ts]);
    } else if (i === 3 || i === 4) {
      await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'DOWN\',\'LIVE\',503,$2,\'UNEXPECTED_STATUS\',($3::timestamptz AT TIME ZONE \'UTC\'))', [monA, 180 + i * 5, ts]);
    } else {
      await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'UP\',\'LIVE\',$2,$3,NULL,($4::timestamptz AT TIME ZONE \'UTC\'))', [monA, 200, 50 + i * 4, ts]);
    }
  }
  // 6 SIMULATED rows on Payments QA + 4 SIMULATED rows on Simulated Only QA.
  for (let i = 0; i < 6; i++) {
    await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'UP\',\'SIMULATED\',200,$2,NULL,($3::timestamptz AT TIME ZONE \'UTC\'))', [monA, 12 + i, new Date(now - (i + 1) * 10 * 60_000).toISOString()]);
  }
  for (let i = 0; i < 4; i++) {
    await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'UP\',\'SIMULATED\',200,$2,NULL,($3::timestamptz AT TIME ZONE \'UTC\'))', [monB, 20 + i, new Date(now - (i + 1) * 10 * 60_000).toISOString()]);
  }
  // 2 UNKNOWN legacy rows (one secret-like text, one empty string) — both must render as "Unrecognized legacy diagnostic".
  await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'DOWN\',\'UNKNOWN\',502,220,\'connect ECONNREFUSED https://legacy-secret.example.test?k=999\',($2::timestamptz AT TIME ZONE \'UTC\'))', [monA, new Date(now - 3 * 60_000).toISOString()]);
  await c.query('INSERT INTO monitor_checks (id,"monitorId",status,source,"statusCode","responseTime","errorMessage","checkedAt") VALUES (gen_random_uuid(),$1,\'DOWN\',\'UNKNOWN\',500,140,\'\',($2::timestamptz AT TIME ZONE \'UTC\'))', [monA, new Date(now - 4 * 60_000).toISOString()]);

  console.log("Synthetic QA checks inserted into day08_manual_qa:", { monA, monB });
  await c.end();
})();
'@ | node
Pop-Location
```

*(Note: because the rate limiter allows 5 registrations/hour per process, create at most 2–3 accounts per session.)*

---

## 6. Manual QA Test Cases

| ID | Steps | Expected result | Pass / Fail |
| --- | --- | --- | --- |
| QA-01 | Open `/analytics` while signed out. | Redirects to `/login`. | Pending |
| QA-02 | Register & sign in as Account A; open `/dashboard`. | Shows Overview, account profile, platform & DB health `UP`. | Pending |
| QA-03 | Open `/analytics` before creating monitors. | Shows `No monitors configured` with `Go to Monitors` link. | Pending |
| QA-04 | Create `Payments QA` and `Simulated Only QA`, insert synthetic checks (Section 5), open `/analytics`. | Default `Live (recorded)` view shows `Source: LIVE recorded rows · Unattested`, **Observed check success rate** `84%` (`21/25`), counts `Live recorded: 25`, `Simulated: 10`, `Unknown legacy: 2`. No "Verified" badge. No destination URL visible. | Pending |
| QA-05 | Click `Simulated` on `/analytics`. | Shows warning banner `Source: Simulated fixture data · Not real endpoint checks`, `100%` (strictly `SIMULATED` rows only), neutral KPI text color, and **dashed** SVG chart lines. | Pending |
| QA-06 | Click `Unknown legacy` on `/analytics`. | Shows `Source: Unknown legacy provenance · Excluded from live metrics` and neutral/warning styling. | Pending |
| QA-07 | Switch `24 hours` → `7 days` → `30 days`; click `Show data table`. | URL `?range=` updates; chart redraws; data table shows `24`, `28`, and `30` bucket rows respectively. Empty/timeout buckets show `—` and visible line gaps (never `0 ms`). | Pending |
| QA-08 | On `/analytics`, click `Payments QA` (also test via **Monitors → Actions → Analytics**). | Opens `/monitors/<id>/analytics`, displays config-reset note, KPI cards, chart, and check history (`Page 1 of 2`). | Pending |
| QA-09 | Click `Next` then `Previous` in check history. | Paginates smoothly (`Page 2 of 2` → `Page 1 of 2`), updates URL `?page=`. | Pending |
| QA-10 | Set `Check status` to `Down`. | Shows `Page 1 of 1 · 4 checks` (`Timeout`, `Network failure`, two `Unexpected status` HTTP `503` rows). | Pending |
| QA-11 | On `Payments QA` analytics, click `Unknown legacy`. | Both legacy rows display `Unrecognized legacy diagnostic`; `legacy-secret.example.test` never appears. | Pending |
| QA-12 | Open `Simulated Only QA` analytics. | Default `Live (recorded)` view shows `No LIVE-recorded checks in window`, `—`, and `Inspect simulated checks` button. | Pending |
| QA-13 | Edit `Payments QA` `Expected HTTP status` (e.g. `201`) in `/monitors`, return to analytics. | Stored status resets to `Not checked` (`PENDING`), while historical checks remain visible. | Pending |
| QA-14 | Sign in as Account B (incognito) and visit Account A's `/monitors/<monA>/analytics` URL. | Shows `Monitor unavailable` (`404`); Account B's `/analytics` shows zero of Account A's data. | Pending |
| QA-15 | Navigate using only `Tab` / `Shift+Tab` / `Enter` on `/analytics` and `/monitors/<id>/analytics`. | Blue focus ring is clearly visible on every control; time range, source buttons, chart data table toggle, status filter, and pagination work with keyboard alone. | Pending |
| QA-16 | Resize browser to `320px` width (DevTools mobile view) and back to `1280px`. | Zero horizontal page overflow; tables stack cleanly with visible column labels; chart fits viewport. | Pending |
| QA-17 | Delete `Payments QA` via **Monitors → Actions → Delete**. | Dialog warns about cascading history delete; confirming removes monitor and its checks from `/analytics`. | Pending |
| QA-18 | Refresh page (`F5`) while signed in. | In-memory token clears and redirects cleanly to `/login`. | Pending |

---

## 7. Verifying Provenance Separation in DevTools

1. Open DevTools (`F12`) → **Network** tab → filter `analytics` / `checks`.
2. Verify every `/api/analytics/*` and `/api/monitors/*/analytics|checks` response includes:
   - Header `Cache-Control: no-store`
   - `provenance.attestationStatus: "UNATTESTED"`
   - No `isVerified`, `verified`, `url`, or raw `errorMessage` field.
3. Confirm changing `?source=LIVE` → `?source=SIMULATED` → `?source=UNKNOWN` never mixes rates or latencies across sources.
4. Confirm manually sending `?source=ALL` returns `400 Validation failed`.

---

## 8. Recording Bugs and Screenshots

Save screenshots locally outside Git (for example `Desktop\day08-qa-screenshots\`) and redact passwords, tokens, and real URLs before sharing. Record each issue with:

| Bug ID | Test case | Viewport / Browser | Severity | Steps to reproduce | Expected | Actual | Screenshot filename |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `QA-BUG-01` | `QA-__` | `320px / Chrome` | High / Med / Low | | | | |

---

## 9. Safe Cleanup (Only After Manual QA Is Finished)

1. Stop only the QA backend/frontend terminals you started (`Ctrl+C`). Leave unrelated processes untouched unless you intend to stop them.
2. Drop **only** the `day08_manual_qa` schema (never `public`):

```powershell
Push-Location backend
@'
const fs = require("node:fs");
const { Client } = require("pg");
const env = Object.fromEntries(
  fs.readFileSync(".env", "utf8").split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
    })
);
(async () => {
  const c = new Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS "day08_manual_qa" CASCADE');
  const pub = await c.query("SELECT (SELECT COUNT(*)::int FROM public.users) AS users, (SELECT COUNT(*)::int FROM public.monitors) AS monitors, (SELECT COUNT(*)::int FROM public.monitor_checks) AS checks");
  console.log("day08_manual_qa dropped. public counts:", pub.rows[0]);
  await c.end();
})();
'@ | node
Pop-Location
```

Expected output confirms `public` stayed intact: `{ users: 3, monitors: 1, checks: 1 }`.
