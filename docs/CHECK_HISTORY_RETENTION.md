# Check-History Retention & Rollup Design

> **Status:** Design specification only (no schema migration or automated deletion job implemented yet). Any retention deletion job or schema change requires explicit owner approval under `AGENTS.md`.

## 1. Storage Growth Model

At the enforced minimum monitoring interval of **60 seconds**:

| Monitors | Checks / Day | Checks / 30 Days | Checks / 90 Days | Checks / Year |
|---:|---:|---:|---:|---:|
| 1 | 1,440 | 43,200 | 129,600 | 525,600 |
| 10 | 14,400 | 432,000 | 1,296,000 | 5,256,000 |
| 100 | 144,000 | 4,320,000 | 12,960,000 | 52,560,000 |
| 1,000 | 1,440,000 | 43,200,000 | 129,600,000 | 525,600,000 |

With indexes on `(monitorId, checkedAt)` and `(monitorId, source, checkedAt)`, single-table storage stays manageable for university MVP scale (~10–100 monitors), but unbounded growth degrades 30-day overview queries, backup size, and vacuum times once total rows cross multi-million scale.

## 2. Retention Tiers (Proposed)

| Tier | Age | Granularity | Storage | Provenance Rule |
|---|---|---|---|---|
| **Hot** | 0–30 days | Raw `monitor_checks` rows | Primary PostgreSQL | Preserve exact `source` (`LIVE`, `SIMULATED`, `UNKNOWN`) |
| **Warm** | 31–180 days | Optional hourly rollups (future additive table) | Primary PostgreSQL | Separate rollup key per `(monitorId, source, hourBucket)` |
| **Cold / Archive** | > 180 days | Exported compressed snapshots or deleted per plan | Object storage (encrypted, owner-approved) | Never merge `SIMULATED` or `UNKNOWN` into `LIVE` |

## 3. Foreign-Key & Incident Safety

- `incidents` references `openedByCheckId` and `resolvedByCheckId` with `ON DELETE SET NULL`.
- Deleting old `monitor_checks` rows **must never delete incident or notification history**.
- **Safe deletion rule:** Skip any check row still referenced by an `OPEN` incident; optionally retain the `openedByCheckId` / `resolvedByCheckId` rows for `RESOLVED` incidents if strict audit traceability is required.
- Preserve strict provenance separation: never backfill or reclassify `UNKNOWN` or `SIMULATED` rows during rollup/archival.

## 4. Batched Pruning Strategy (Future Job)

1. Run only during off-peak maintenance windows behind a dedicated PostgreSQL advisory lock (`retention-pruner`).
2. Delete in bounded batches (`LIMIT 5000`) ordered by `("checkedAt" ASC, id ASC)` to avoid long table locks, WAL spikes, and interference with monitoring transactions:
   ```sql
   -- Illustrative query ONLY (do not schedule without owner approval and backup verification)
   DELETE FROM monitor_checks
   WHERE id IN (
     SELECT c.id
     FROM monitor_checks c
     WHERE c."checkedAt" < NOW() - INTERVAL '90 days'
       AND NOT EXISTS (
         SELECT 1 FROM incidents i
         WHERE i.status = 'OPEN'
           AND (i."openedByCheckId" = c.id OR i."resolvedByCheckId" = c.id)
       )
     ORDER BY c."checkedAt" ASC, c.id ASC
     LIMIT 5000
   );
   ```
3. Sleep briefly between batches and abort cleanly if replication lag or lock timeouts occur.
4. Track redacted metrics only (`deletedRows`, `durationMs`, `oldestRetainedBucket`).

## 5. Future Partitioning & Rollup Triggers

Consider implementing additive schema work only when triggered by measured telemetry:

- **Hourly Rollup Table (`monitor_check_hourly_rollups`)** when 30-day `/api/analytics/overview` exceeds database deadlines at target tenant concurrency.
- **Monthly Range Partitioning on `monitor_checks.checkedAt`** when raw table size exceeds ~10–20M rows (allows `DROP PARTITION` instead of heavy `DELETE` + `VACUUM`).
- **Pre-change Requirements:** Verified backup/restore drill, ADR update, explicit owner approval, and full disposable-schema migration test.
