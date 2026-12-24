# Architecture

## Implemented system context

```mermaid
flowchart LR
    User["Project user"] --> UI["React / Vite workspace"]
    User --> Client["Local API client"]
    UI -->|Auth, profile, monitor CRUD, analytics, history, incidents, and health| API["Express REST API"]
    Client -->|Health, auth, monitor CRUD, analytics, history, incidents| API
    API -->|Prisma| DB[("PostgreSQL")]
```

The UI uses one typed client for authentication, Monitor Management, analytics/check history, incidents, and both health checks. The auth provider verifies the account profile and supplies session-bound operations to the dashboard, monitor, analytics, and incident pages without exposing tokens to page components. The incident pages provide source/status filters, bounded pagination, safe provenance labels, and read-only details. See the [incident API contract](API_SPECIFICATION.md#incident-management), [Day 06 guide](day-06-monitor-management-ui.md), [Day 08 contract](day-08-monitoring-analytics.md), and [stack ADR](adr/0001-technology-stack.md).

## Implemented backend layers

```mermaid
flowchart TD
    App["Express application"] --> Router["Feature routers"]
    Router --> Middleware["JWT verification and account guard, or rate limit"]
    Middleware --> Controller["HTTP controllers"]
    Middleware -->|Indexed account lookup on protected routes| Service
    Controller --> Schema["Zod request schemas"]
    Controller --> Service["Auth, monitor, and analytics services"]
    Service --> Client["Shared database abstraction (Prisma)"]
    Controller -->|Database health probe| Client
    Client --> DB[("PostgreSQL")]
```

Routes wire middleware to handlers. Controllers validate HTTP inputs and shape responses. Services own typed business and persistence operations. Analytics reads run inside `boundedTransaction(..., RepeatableRead)` using `monitorReadFence`, parameterized `Prisma.sql`, half-open UTC windows, single-source filtering, and owned `monitorId = ANY(...)` index pushdown for tenants with `<= 100` monitors. The database health handler uses the shared client directly for a small connectivity probe. The JavaScript build goes to `backend/dist` and must be generated before `npm start`.

The application sets `Cache-Control: no-store` for auth, monitor, and analytics routes before middleware can send a response. Protected routes verify the token before looking up the account. The guard provides the current account ID for monitor and analytics operations and passes an already selected public profile to `/api/auth/me`, which keeps the profile path to one account query. See the [security design](SECURITY_DESIGN.md#implemented-identity-and-authorization) for failure handling and limits.

## Implemented Monitor Management use cases

```mermaid
flowchart LR
    Owner["Authenticated account"] --> Create["Create monitor"]
    Owner --> List["List, filter, search, paginate"]
    Owner --> Read["Read owned monitor"]
    Owner --> Edit["Edit, enable or disable"]
    Owner --> Delete["Delete monitor and dependent history"]
    Create --> Policy["Verify JWT and current account before applying owner scope"]
    List --> Policy
    Read --> Policy
    Edit --> Policy
    Delete --> Policy
```

See the [API reference](API_SPECIFICATION.md) and the [Day 04 guide](day-04-monitor-management.md) for the creation sequence and response examples.

## Controlled monitoring workflow

```mermaid
flowchart TD
    Schedule["Schedule due active monitors"] --> Policy["Match a separate synthetic operator grant"]
    Policy -->|Allowed| Request["Execute a bounded canned fixture"]
    Policy -->|Denied| Block["Record policy outcome without a request"]
    Request --> Store["Persist check and update current monitor atomically"]
```

Ordinary startup leaves monitoring off and rejects explicit live mode before binding HTTP. A simulated deployment verifies the database boundary and provenance schema before binding. Check persistence atomically writes the result, monitor projection, and any source-matched incident transition using the existing transaction fences. Two qualifying DOWN checks open an incident; two qualifying UP checks resolve it. SIMULATED and UNKNOWN checks cannot change LIVE incidents. Email delivery remains later work. See the [Day 07 design and lifecycle](day-07-monitoring-engine.md), [incident API contract](API_SPECIFICATION.md#incident-management), [controlled live request flow](day-07b-live-monitoring.md), and [outbound security gate](SECURITY_DESIGN.md#outbound-monitoring).
