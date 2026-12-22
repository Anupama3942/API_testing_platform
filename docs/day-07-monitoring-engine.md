# Day 07 — Controlled monitoring engine

Day 07 runs a single-process scheduler against canned fixtures and stores outcomes in the existing `Monitor` and `MonitorCheck` tables. The simulated transport receives only the configured method and fixture outcome. It opens no sockets and resolves no names.

## Operator configuration

The default is `MONITORING_MODE=off`. To stop a simulated worker, set the mode back to `off` and restart the API. A graceful stop stops admission and cancels outstanding checks. Run one API process with the worker enabled. Stop the old process before starting its replacement.

For an isolated demonstration, create a monitor for a disposable account using a canonical HTTPS URL under the reserved `.test` domain. Set `MONITORING_MODE=simulated` and set `MONITORING_GRANTS_JSON` to a JSON array of 1–20 operator grants. The IDs below represent the disposable monitor and its owner.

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

Use `HEAD` for a matching HEAD configuration. Other canned outcomes are `{"kind":"network-failure"}` and `{"kind":"timeout"}`. Grants match the monitor ID, owner ID, exact canonical URL, and method. User-editable fields cannot grant permission. Existing rows are ineligible until granted. Duplicate IDs, invalid fields, unsupported modes, or invalid grants leave the worker off and emit a fixed diagnostic. The worker ignores rows outside its grant set and denies changed configurations that no longer match. Restart the API to change the grant set.

## Architecture and lifecycle

```mermaid
flowchart LR
    Server[Express startup and shutdown] --> Scheduler[Single scheduler]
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

A monitor without history is due on its next eligible scan. Otherwise, its next check is due one configured interval after the last completed check. The database records check timestamps and the process uses monotonic time for deadlines and cooldowns. A restart rebuilds due times from history and skips missed intervals. An attempt stopped before it was persisted can be eligible after restart.

Importing the Express app creates no worker. The startup entry point waits for Prisma and the HTTP listener before it starts a configured worker. Shutdown stops admission, closes HTTP, and cancels checks. HTTP and worker cleanup get five seconds to drain, followed by up to two seconds for Prisma disconnect. Repeated shutdown calls share the same cleanup.

## Results and transactions

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant D as PostgreSQL
    participant T as Canned transport
    S->>D: Read active candidates and latest checks
    S->>S: Match grant and reserve monitor
    S->>D: Confirm current configuration
    S->>T: Simulate GET or HEAD with an abort signal
    T-->>S: Status, failure, or timeout
    S->>D: Verify snapshot, update status, and insert check atomically
    alt Snapshot stale
        D-->>S: Discard outcome
    else Commit acknowledgement lost
        S->>D: Look up the stable attempt ID once
    else Commit confirmed
        D-->>S: Save check and status
    end
```

The runner compares the received status exactly and measures simulated duration with the monotonic clock. Timeouts and transport failures store a fixed diagnostic with no HTTP status or response duration. Cancellation leaves no check record. Bodies, headers, credentials, destination URLs, and raw exceptions stay out of result records and worker logs.

Transport runs outside transactions. The final write checks the owner, active flag, configuration, and update timestamp. It updates the monitor and inserts the result together. A failed insert rolls back the status update. Relevant CRUD edits and monitor deletion cancel active checks in the API process. Direct database deletion, including an account cascade, is covered by snapshot rejection or the foreign-key cascade. An uncertain commit gets one lookup by attempt ID. It never triggers another write or a repeated check.

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> UP: Exact expected status
    PENDING --> DOWN: Mismatch, timeout, or transport failure
    UP --> DOWN: Check fails
    DOWN --> UP: Exact expected status
    UP --> PENDING: Check settings change through CRUD
    DOWN --> PENDING: Check settings change through CRUD
    UP --> UP: Exact expected status
    DOWN --> DOWN: Check fails
```

Activity and stored status remain separate. Policy denials, shutdown, and stale results preserve stored status. Checks create no incidents or notifications.

## Requirements before real transport

Real transport requires separate approval, verified permission for every destination, reviewed DNS and connection-time peer checks with normal TLS verification, and default-deny egress independently tested in the actual worker environment. Redirects, ambient proxies, arbitrary request headers, and request bodies stay excluded. Restrict destinations and ports, and bound resolution, sockets, header size, and deadlines. Use controlled isolated fixtures to verify each control. [Security design](SECURITY_DESIGN.md#outbound-monitoring)

Reservations and CRUD coordination cover one API process. There is no distributed claim or exactly-once guarantee across crashes. One monitor on a one-minute interval can add up to 1,440 rows each day. Keep demonstration runtime and fleet size small. A production rollout needs worker isolation, durable claims, tenant quotas, and a retention policy.

## Verification

The standard backend `npm test` command runs the original CRUD suite, worker unit cases, and worker database integration cases against disposable PostgreSQL. The existing frontend suite uses local API fixtures. Simulated results provide no evidence of real endpoint reachability or network isolation.

Local verification passed 36 backend tests, including all 19 existing cases, and all 42 frontend Playwright checks. Clean installs, Prisma 6.19.3 generation and validation, backend and frontend builds, strict worker-test type checking, frontend lint, and both audit modes for both packages passed. The existing migration applied to fresh loopback PostgreSQL. A compiled startup smoke run saved a check for the approved fixture and left the unapproved monitor untouched. Hosted CI remains pending.
