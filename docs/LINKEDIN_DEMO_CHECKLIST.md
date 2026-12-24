# LinkedIn & Portfolio Demo Checklist

Use this checklist before recording a walkthrough video, capturing screenshots, or publishing a post about **NextroAPI (API Monitoring Platform)**.

## 1. Pre-Recording Safety Checks (No Leaks)

- [ ] Close terminals displaying `.env`, `DATABASE_URL`, `JWT_SECRET`, bearer tokens, or raw DNS/IP outputs.
- [ ] Use a dedicated demo account with a throwaway password — never show personal emails or credentials on screen.
- [ ] Confirm `MONITORING_MODE=off` for the Express API server during the browser walkthrough.
- [ ] Hide browser bookmarks, notifications, and unrelated tabs.
- [ ] Keep screen recording focused on the app window (`1280×720` desktop and optional `320px` mobile check).

## 2. Honest Framing & Provenance Disclaimers

- [ ] Clearly label **simulated checks** as `SIMULATED` — never imply synthetic fixtures are real uptime.
- [ ] Clearly label bounded local real-HTTPS checks as **`LIVE` (`UNATTESTED`)** — explain they were executed by an operator-approved local runner, not an always-on production SaaS cluster.
- [ ] State clearly that **unattended production `LIVE` monitoring remains gated** under ADR 0004 pending independent Linux egress isolation verification.
- [ ] Refer to uptime metrics accurately as **observed check success rate**, never guaranteed continuous availability or SLA compliance.
- [ ] Do not expose destination URLs for private endpoints or any unauthorized third-party targets.

## 3. Recommended 90-Second Demo Flow

1. **Problem & Architecture (15s):** Show the Mermaid architecture diagram in `README.md` highlighting separated API vs non-root Worker planes and ADR 0004 hard gates.
2. **Auth & Monitor Management (15s):** Sign in and open the Monitors dashboard (show responsive layout and clean design tokens).
3. **Provenance-Separated Analytics (20s):** Switch between `24h` / `7d` / `30d` windows and toggle `LIVE` / `SIMULATED` / `UNKNOWN` tabs to show strict separation and the accessible latency trend chart.
4. **Incident Lifecycle & Notifications (20s):** Show an `OPEN` → `RESOLVED` incident derived from two consecutive checks, the unread notification bell, Notifications history, and Notification Settings toggles (`incidentOpenedEnabled`, `incidentResolvedEnabled`).
5. **Security & Engineering Rigor (20s):** Briefly show `scripts/verify-worker-egress.sh --dry-run` JSON output, non-root `Dockerfile.api` / `Dockerfile.worker`, and the passing CI/test summary (exact verified counts only).

## 4. Key Talking Points for the Post

- Multi-tenant SaaS architecture built from scratch as a university MVP with production-style security boundaries (SSRF public-IP enforcement, DNS pinning, redirect refusal, bounded transactions, advisory locks, quarantine fencing).
- Honest provenance modeling (`LIVE`, `SIMULATED`, `UNKNOWN`, `UNATTESTED`) instead of hiding synthetic data behind green uptime badges.
- Strict separation of concerns: React/Vite frontend, Express/Prisma API (`MONITORING_MODE=off`), standalone non-root worker container (`worker-entrypoint.js`), and operator-only `grant-cli.ts` with `--confirm` and redacted output.
- Automated verification: strict TypeScript builds, unit + PostgreSQL integration tests in disposable schemas, Playwright desktop + `320px` mobile tests, dependency audits, and Docker container security-gate checks.

## 5. Final Review Before Publishing

- [ ] Every metric/test count quoted matches actual executed output from the latest run.
- [ ] Zero secrets, private URLs, raw IPs, JWTs, or personal emails appear in any video frame, screenshot, or caption.
- [ ] No claims of production readiness, continuous SLA attestation, or active unattended LIVE monitoring.
