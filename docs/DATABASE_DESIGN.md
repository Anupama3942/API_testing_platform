# Database design

The [Prisma schema](../backend/prisma/schema.prisma) defines the models and indexes. The [migration history](../backend/prisma/migrations) records deployable SQL. Apply existing migrations to an explicitly selected development or test database. Use a separate shadow database for authoring migrations.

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
        boolean isActive
    }
    MONITOR_CHECK {
        uuid id PK
        uuid monitorId FK
        CheckStatus status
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
| `Monitor` | `monitors` | Owner, endpoint configuration, interval, timeout, expected status, activity, and derived status. |
| `MonitorCheck` | `monitor_checks` | Check result, HTTP status, duration, and diagnostic fields. The schema and fixtures exist; runtime checks are planned. |
| `Incident` | `incidents` | Title, description, status, and incident timestamps. The schema exists; incident lifecycle APIs are planned. |

The migration indexes monitor ownership and activity, check history by monitor and time, and incidents by monitor and status. Monitor list queries use the authenticated owner and stable `createdAt DESC, id DESC` ordering. Monitor deletion cascades to checks and incidents. Deleting a user therefore also removes that user's monitors and dependent rows. Disabling a monitor preserves history.

Document and review retention or indexing changes with representative data before altering the schema. Backup and recovery considerations are in the [security design](SECURITY_DESIGN.md).
