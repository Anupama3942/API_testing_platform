# Day 08 — Monitoring analytics contracts and Phase 1 decisions

> **Status:** Phases 1–5 implemented and verified (backend contracts, validation, math helpers, three authenticated endpoints, isolated PostgreSQL regression suite, multi-tenant query-plan hardening, frontend `/analytics` and `/monitors/:id/analytics` UI, Playwright fixtures, and real non-mocked browser-to-PostgreSQL integration check). Deployable `MONITORING_MODE=live` remains disabled. **Manual owner QA acceptance is pending**—see [DAY08_MANUAL_QA_GUIDE.md](DAY08_MANUAL_QA_GUIDE.md).

## Provenance and verification contract

Stored `CheckSource` alone does **not** prove independently attested real-world availability or continuous uptime. Day 08 intentionally avoids any boolean `isVerified` / `verified` flag.

Instead, every analytics and check-history response carries `provenance`:

| `source` | `provenanceClass` | `eligibleForLiveAnalytics` | `attestationStatus` | Meaning |
| --- | --- | --- | --- | --- |
| `LIVE` | `LIVE_RECORDED` | `true` | `UNATTESTED` | Rows recorded with `source = LIVE`. Reflects stored check observations only; does not independently attest external availability, network egress, continuous uptime, or an SLA. |
| `SIMULATED` | `SIMULATED_FIXTURE` | `false` | `UNATTESTED` | Controlled simulated fixture checks. Never represents real outbound requests or availability. |
| `UNKNOWN` | `UNKNOWN_LEGACY` | `false` | `UNATTESTED` | Legacy or unattributed checks whose origin cannot be established. Excluded from live analytics. |

- Query validation defaults `source` to `LIVE` (fail closed) and rejects mixed values such as `ALL`.
- `provenanceCounts` reports raw row counts per source only—never blended rates or latencies.

## Observed check success rate semantics

Day 08 uses `observedSuccessRate` (not `uptimePercentage`):

- Calculated strictly over completed checks matching `(owner, [monitor], [start, end), source)`.
- `totalChecks = upChecks + downChecks`; `TIMEOUT` and `NETWORK_FAILURE` checks count as `DOWN`.
- Returns `null` when `totalChecks === 0` (never `0%` or `100%`).
- Measures discrete check outcomes only. Outages between check intervals or gaps when no worker ran are unobserved; this metric is **not** continuous availability or an SLA figure.
- Check history and analytics span monitor configuration resets (`includesHistoryAcrossConfigResets: true`) because `monitor_checks` does not currently store a config-generation identifier.

## Window, latency, and privacy rules

- **Half-open UTC window `[start, end)`:** `24h` (24 × `1h` buckets), `7d` (28 × `6h` buckets), `30d` (30 × `1d` buckets). Empty buckets and latency-less buckets emit `null` so charts leave visible gaps instead of plotting `0 ms`.
- **Latency policy (`MEASURED_RESPONSES_INCLUDING_HTTP_DOWN`):** Includes non-negative measured `responseTime` values from `UP` checks and HTTP-responded `DOWN` checks (`UNEXPECTED_STATUS`, `REDIRECT_REFUSED`). Checks without duration (`TIMEOUT`, `NETWORK_FAILURE`, null legacy values) are excluded and reported via `excludedCount`.
- **Small sample indicator:** `isLowSample` is `true` when `0 < sampleCount < 20`, signaling that P95/P99 values closely mirror `maxMs`.
- **Response hygiene:** `AnalyticsMonitorProjection` omits destination `url`. `sanitizeErrorCode` allowlists only `UNEXPECTED_STATUS`, `REDIRECT_REFUSED`, `TIMEOUT`, and `NETWORK_FAILURE`; any other non-null stored value (including arbitrary legacy text, URLs, credentials, or empty string `""`) maps to `"LEGACY_ERROR"`.

## Query validation and pagination bounds

- All query schemas use `z.strictObject` (rejecting unknown keys such as `userId`, `ownerId`, `monitorId`, or `isVerified`) and canonical positive integers (`/^[1-9]\d{0,5}$/`), rejecting `0`, leading zeros, signs, decimals, scientific notation, whitespace, empty strings, and repeated-parameter arrays.
- Check history (`monitorChecksQuerySchema`): `page` in `1..500`, `limit` in `1..100` (default `20`), `(page - 1) * limit <= 10_000`.
- Overview (`analyticsOverviewQuerySchema`): `page` in `1..101`, `limit` in `1..50` (default `10`), `(page - 1) * limit <= 1_000`.
- Deep history browsing beyond offset `10_000` is out of scope for offset pagination and should adopt keyset/cursor pagination on `(checkedAt DESC, id DESC)` in a later phase.

## Approved decisions and Phase 3 performance notes

1. **Empty string legacy diagnostic (`""`):** Preserved as `"LEGACY_ERROR"`.
2. **Latency inclusion policy:** `MEASURED_RESPONSES_INCLUDING_HTTP_DOWN` (`responseTime IS NOT NULL AND >= 0`); excludes `null` and negative values.
3. **Overview sorting & rate weighting:** Check-weighted `observedSuccessRate`; monitor breakdown ordered `createdAt DESC, id DESC`.
4. **Multi-tenant index pushdown (applied in Phase 3):** `getAnalyticsOverview` passes owned `c."monitorId" = ANY($monitorIds::uuid[])` when a tenant owns `<= 100` monitors (always paired with `JOIN monitors m ON m.id = c."monitorId" WHERE m."userId" = $userId::uuid`). On a 200,000-row multi-tenant PostgreSQL 18.6 benchmark, this switched summary/series queries from `Seq Scan` to `Bitmap Index Scan` (Tenant A 100k rows: `711.18 ms → 302.28 ms` median; Tenant B 30k rows: `822.88 ms → 81.69 ms` median). Single-monitor calls pass `c."monitorId" = $id::uuid AND m.id = $id::uuid`.
5. **Discarded alternatives:** Materialized CTE + `percentile_cont(ARRAY[...])` (`294 ms` vs `172 ms`) and per-bucket frequency-histogram CTEs (`1,947–3,502 ms` vs `321 ms`) were benchmarked and rejected as slower than `ANY(...)` + standard `percentile_cont`.
6. **Deferred items (require separate approval):**
   - Composite index `("monitorId", source, "checkedAt" DESC)` for mixed-source filtering and tenants exceeding `100` monitors.
   - Hourly rollups / retention cleanup before single-tenant 30-day volume exceeds ~100k rows.
   - Shared owner read-lock option in `monitor-transaction.ts` to reduce same-tenant `503 MONITOR_BUSY` under concurrent 30-day overview requests (currently reuses existing exclusive `monitorReadFence(tx, userId)`).
   - Keyset/cursor pagination on `(checkedAt DESC, id DESC)` beyond offset `10_000`.
   - Backend ESLint configuration and read-specific rate limiting (logged in `TECHNICAL_DEBT.md`).
7. **Dashboard route placement (Phase 4):** Dedicated `/analytics` and `/monitors/:id/analytics` routes.
