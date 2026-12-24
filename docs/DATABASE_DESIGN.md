# Database design

The [Prisma schema](../backend/prisma/schema.prisma) defines the models and indexes. The [migration history](../backend/prisma/migrations) records deployable SQL. Phase 02 migration rehearsal is limited to explicitly provisioned disposable databases. Use a separate shadow database for authoring migrations.

```mermaid
erDiagram
    USER ||--o{ MONITOR : owns
    MONITOR ||--o{ MONITOR_CHECK : records
    MONITOR ||--o{ INCIDENT : tracks
    USER {
        uuid id PK
        string email UK
        string passwordHash
    }
    MONITOR {
        uuid id PK
        uuid userId FK
        string name
        string url
        HttpMethod method
        MonitorStatus status
        CheckSource statusSource
        boolean isActive
    }
    MONITOR_CHECK {
        uuid id PK
        uuid monitorId FK
        CheckStatus status
        CheckSource source
        datetime checkedAt
    }
    INCIDENT {
        uuid id PK
        uuid monitorId FK
        IncidentStatus status
        datetime startedAt
    }
```

| Prisma model | Table | Current usage |
| --- | --- | --- |
| `User` | `users` | Account identity with unique email and a stored password hash. |
| `Monitor` | `monitors` | Owner, endpoint configuration, interval, timeout, expected status, activity, and stored status with provenance. |
| `MonitorCheck` | `monitor_checks` | Check result, source, HTTP status, duration, and diagnostic fields. |
| `Incident` | `incidents` | Source-scoped OPEN/RESOLVED lifecycle, sanitized classification, transition check references, and timestamps. Check persistence evaluates transitions in the same transaction; authenticated APIs are read-only. |

The migration indexes monitor ownership and activity, check history by monitor and time, and incidents by monitor and status. Monitor list queries use the authenticated owner and stable `createdAt DESC, id DESC` ordering. Monitor deletion cascades to checks and incidents. Deleting a user therefore also removes that user's monitors and dependent rows. Disabling a monitor preserves history.

The Day 10 migration adds nullable or constant-defaulted fields and preserves existing incident rows, assigning legacy rows `source=UNKNOWN`. Foreign keys to check records use `ON DELETE SET NULL`; monitor deletion still cascades the full incident. A partial unique index permits at most one OPEN incident per `(monitorId, source)`. Because old rows receive `UNKNOWN`, a database with multiple pre-existing OPEN incidents for one monitor will fail index creation and roll back the migration without deleting those rows. Before applying the migration to any existing database, run a read-only duplicate-OPEN preflight and resolve any results under an explicitly approved data policy.

## Result provenance

`CheckSource` has three values. `UNKNOWN` covers legacy rows and a monitor with no recorded check. `SIMULATED` identifies a controlled fixture result. `LIVE` identifies a check performed through the authorized live transport. Phase 02 adds the enum and two required columns with constant `UNKNOWN` defaults. Legacy results keep their stored status and other fields. Source is never inferred from URLs, timing, or seed conventions.

Each worker inserts the check and updates the monitor status and source in one transaction. Scheduling uses the latest completed check of that worker's source. A change to method, URL, timeout, or expected status resets the projection to `PENDING / UNKNOWN` and retains history. Renaming, rescheduling, or changing activity retains the projection. Use explicit `source = LIVE` predicates for all future live result consumers. When the filtered uptime denominator is zero, report no verified data.

### Migration and rollback

On a populated disposable PostgreSQL instance, stop worker writes, capture the expected row values, review the SQL, and apply the migration using the dedicated provisioner. Recheck every legacy field, the new defaults, and cascade behavior before enabling an isolated worker. See the [migration fixture](../backend/tests/provenance-migration.fixture.sql) and [deployment procedure](DEPLOYMENT.md#provenance-migration).

PostgreSQL uses a constant default without rewriting all legacy rows, but adding each column requires an `ACCESS EXCLUSIVE` table lock. The transaction gives each lock acquisition five seconds and rolls back its DDL on failure. Schedule a quiet period and diagnose any blocking transaction before a deliberate retry. Keep the additive columns when rolling back application code and keep simulation disabled until a provenance-aware reader is available. Removing those columns would discard provenance. [PostgreSQL ALTER TABLE](https://www.postgresql.org/docs/18/sql-altertable.html) · [Constant defaults](https://www.postgresql.org/docs/18/ddl-alter.html)

Document and review retention or indexing changes with representative data before altering the schema. Backup and recovery considerations are in the [security design](SECURITY_DESIGN.md).
