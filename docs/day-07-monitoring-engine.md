# Day 07 — Controlled monitoring engine

Day 07A provides a single-process scheduler for canned fixtures on independently verified disposable PostgreSQL. The simulated transport receives only the configured method and fixture outcome. It opens no sockets and resolves no names. Ordinary deployments keep the worker off. [Day 07B live monitoring](day-07b-live-monitoring.md) uses the same worker lifecycle with separate grants and provenance.

## Operator configuration

Use `MONITORING_MODE=off` for ordinary startup. Simulated mode verifies the protected socket, the active provisioner proof, and the provenance schema before binding HTTP. Each application transaction rechecks identity on the session it uses. See the [deployment requirements](DEPLOYMENT.md#simulation-database-boundary).

The isolated runtime reads an array of 1–20 exact operator grants from `MONITORING_GRANTS_JSON`. The IDs below represent a disposable monitor and its owner.

```json
[
  {
    "monitorId": "00000000-0000-4000-8000-000000000001",
    "userId": "00000000-0000-4000-8000-000000000002",
    "url": "https://fixture.test/health",
    "method": "GET",
    "fixture": { "kind": "response", "statusCode": 200 }
  }
]
```

Use `HEAD` for a matching HEAD configuration. Other canned outcomes are `{"kind":"network-failure"}` and `{"kind":"timeout"}`. Grants match the monitor ID, owner ID, exact canonical URL, and method. User-editable fields cannot grant permission. The policy rejects duplicate IDs and invalid settings. The worker ignores rows outside its grant set and denies changed configurations that no longer match.

## Architecture and lifecycle

```mermaid
flowchart LR
    Verified[Verified disposable deployment] --> Scheduler[Single scheduler]
    Scheduler --> Repository[Bounded candidates and latest checks]
    Repository --> DB[(PostgreSQL)]
    Scheduler --> Policy[Operator fixture grants]
    Policy --> Runner[Deadline and status evaluation]
    Runner --> Fixture[Canned transport]
    Runner --> Commit[Guarded result transaction]
    CRUD[Owner-scoped CRUD] --> Gate[Per-monitor coordination]
    Gate --> Commit
    Commit --> DB
```

The first scan runs after five seconds. The scheduler waits another five seconds after each scan finishes. Admission rotates through due rows in UUID order. Limits are four jobs globally, two per owner, and one per fixture origin. Each admitted monitor stays reserved until its simulated work and persistence finish. Work is not queued when slots are full.

A monitor without simulated history is due on its next eligible scan. Otherwise, the latest persisted `SIMULATED` check and the current interval determine its due time. Both `UP` and `DOWN` count as completed results. Infrastructure failures and grant denials get separate monotonic backoff capped at four ticks. Relevant edits discard obsolete backoff. A restart rebuilds due times from source-filtered history and skips missed intervals.

Importing the Express app creates no worker. Shutdown stops admission for both worker checks and monitor mutations. Within five seconds, it drains HTTP and every admitted monitor create, update and delete, then rechecks quarantines. A clean drain gives Prisma up to two seconds to disconnect. If the deadline expires or termination remains unconfirmed, shutdown reports `SHUTDOWN_UNCONFIRMED` and exits unsuccessfully with protections still held. Disconnecting Prisma does not establish transaction termination. Repeated shutdown calls share the same cleanup.

## Results and transactions

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant D as PostgreSQL
    participant T as Canned transport
    S->>D: Read active candidates and latest simulated checks
    S->>S: Match grant and reserve monitor
    S->>D: Confirm current configuration
    S->>T: Simulate GET or HEAD with an abort signal
    T-->>S: Status, failure, or timeout
    S->>D: Verify snapshot and persist check and status with SIMULATED source
    alt Snapshot stale
        D-->>S: Discard outcome
    else Commit acknowledgement lost
        S->>D: Fence the old transaction and look up the stable attempt ID
    else Commit confirmed
        D-->>S: Save check and status
    end
```

The runner compares the received status exactly and measures simulated duration with the monotonic clock. Timeouts and transport failures store a fixed diagnostic with no HTTP status or response duration. Cancellation prevents pending work from continuing where possible. It cannot undo a committed transaction, including one whose acknowledgement was lost. Bodies, headers, credentials, destination URLs, and raw exceptions stay out of result records and worker logs.

Transport and freshness reads run outside the write gate. The final write checks the owner, active flag, configuration, and update timestamp and atomically updates the monitor and inserts the result. Relevant CRUD edits cancel active checks where possible. Direct database deletion is covered by snapshot rejection or the foreign-key cascade.

Ownership is checked before entering the worker queue and again in the write. The worker gate bounds work at four active operations, two waiters per monitor, sixteen waiters overall, and 250 ms waiting. HTTP monitor writes have a separate cap of twenty active or quarantined operations. Up to four ownership preflight reads can run concurrently. Off-mode HTTP writes skip the worker queue and still use PostgreSQL advisory locks. The database sets lock and statement deadlines, with a transaction deadline on PostgreSQL 17 and newer.

Each create reserves a monitor ID before dispatch. A monitor fence protects the individual write, and an owner fence protects collection reads while a create or other mutation can still change the collection. An unconfirmed HTTP write keeps its slot until the server reacquires the transaction fences and reads the authoritative owner-scoped state. A conflicting read or write receives a retryable response while that state remains unresolved. Reconciliation never replays the original write. The worker uses the same termination proof plus the stable check attempt ID, with up to three background reconciliation attempts for a worker check. Exhausted worker protections stay in place.

HTTP quarantine recovery runs even with monitoring off. A timer runs only while there are entries to check. It rotates through eligible owners, starts at most one background confirmation every 250 ms, and backs failed checks off to a maximum of 30 seconds per entry. Confirmation uses short-lived node-postgres connections with a 1.2 second socket deadline and waits for socket closure before returning capacity. It verifies the original database identity and reads authoritative state after acquiring the writer's fences. Shutdown cancels scheduled checks and waits for an active confirmation within its drain budget. [Dedicated confirmation connections](adr/0003-dedicated-quarantine-confirmation.md)

```mermaid
stateDiagram-v2
    state "PENDING / UNKNOWN" as Pending
    state "UP or DOWN / UNKNOWN" as Legacy
    state "UP / SIMULATED" as SimUp
    state "DOWN / SIMULATED" as SimDown
    [*] --> Pending
    Legacy --> SimUp: Exact expected simulated status
    Legacy --> SimDown: Simulated failure
    Pending --> SimUp: Exact expected simulated status
    Pending --> SimDown: Simulated failure
    SimUp --> SimDown: Simulated failure
    SimDown --> SimUp: Exact expected simulated status
    Legacy --> Pending: Check configuration reset
    SimUp --> Pending: Check configuration reset
    SimDown --> Pending: Check configuration reset
```

At the Day 07 milestone, checks did not create incidents or notifications. Day 10 adds incident transitions within the same check persistence transaction, strictly separated by source; email notifications remain out of scope. Activity and stored status remain separate. Disabling a monitor preserves status, source, and history. Policy denials, shutdown, and stale results preserve the last projection. The ordinary seed creates configuration only and leaves a previous seed record intact. Future live consumers must require explicit `LIVE` provenance. [Database design](DATABASE_DESIGN.md#result-provenance) · [Incident API contract](API_SPECIFICATION.md#incident-management)

## Requirements before live activation

Live activation requires separate approval, verified permission for every destination, and default-deny egress independently tested in the actual worker environment. [Security design](SECURITY_DESIGN.md#outbound-monitoring) · [Live deployment](DEPLOYMENT.md#live-monitoring-egress)

Reservations and CRUD coordination cover one API process. There is no distributed claim or exactly-once guarantee across crashes. One monitor on a one-minute interval can add up to 1,440 rows each day. Keep demonstration runtime and fleet size small. A production rollout needs worker isolation, durable claims, tenant quotas, and a retention policy.

## Verification

The standard backend `npm test` command runs the original CRUD suite, worker unit cases, and worker database integration cases against disposable PostgreSQL. The existing frontend suite uses local API fixtures. Simulated results provide no evidence of real endpoint reachability or network isolation.

The standard suites retain the Phase 01 interval, contention, fencing, and cancellation cases. Phase 02 adds mixed-source persistence and API cases, provenance labels, and a populated migration rehearsal. The independent Linux suite rejects invalid proof and missing schema, exercises revocation on reconnect, and verifies provenance after restart and off-mode startup. [Testing strategy](TESTING_STRATEGY.md)
