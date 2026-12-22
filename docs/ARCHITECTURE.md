# Architecture

## Implemented system context

```mermaid
flowchart LR
    User["Project user"] --> UI["React / Vite health UI"]
    User --> Client["Local API client"]
    UI -->|Health requests| API["Express REST API"]
    Client -->|Health, auth, monitor CRUD| API
    API -->|Prisma| DB[("PostgreSQL")]
```

The UI currently calls the two health APIs. Register, login, profile, and monitor APIs are available to a local API client. The backend listens on loopback and allows the configured local frontend origin. For alternatives considered, see the [stack ADR](adr/0001-technology-stack.md).

## Implemented backend layers

```mermaid
flowchart TD
    App["Express application"] --> Router["Feature routers"]
    Router --> Middleware["JWT auth or rate limit where applicable"]
    Middleware --> Controller["HTTP controllers"]
    Controller --> Schema["Zod request schemas"]
    Controller --> Service["Auth and monitor services"]
    Service --> Client["Shared Prisma client"]
    Controller -->|Database health probe| Client
    Client --> DB[("PostgreSQL")]
```

Routes wire middleware to handlers. Controllers validate HTTP inputs and shape responses. Services own typed business and persistence operations. The database health handler uses the shared client directly for a small connectivity probe. The JavaScript build goes to `backend/dist` and must be generated before `npm start`.

## Implemented Monitor Management use cases

```mermaid
flowchart LR
    Owner["Authenticated account"] --> Create["Create monitor"]
    Owner --> List["List, filter, search, paginate"]
    Owner --> Read["Read owned monitor"]
    Owner --> Edit["Edit, enable or disable"]
    Owner --> Delete["Delete monitor and dependent history"]
    Create --> Policy["Derive owner from verified JWT"]
    List --> Policy
    Read --> Policy
    Edit --> Policy
    Delete --> Policy
```

See the [API reference](API_SPECIFICATION.md) and the [Day 04 guide](day-04-monitor-management.md) for the creation sequence and response examples.

## Proposed monitoring workflow

```mermaid
flowchart TD
    Schedule["Schedule due active monitors"] --> Policy["Validate authorized destination and egress policy"]
    Policy -->|Allowed| Request["Perform bounded HTTP check"]
    Policy -->|Denied| Block["Record policy outcome without a request"]
    Request --> Store["Persist check and update monitor status"]
    Store --> Evaluate["Evaluate incident transition"]
    Evaluate --> Notify["Notify when policy requires"]
```

The scheduler, outbound requester, incident transitions, and email delivery are proposed. The implementation must meet the [security requirements](SECURITY_DESIGN.md#outbound-monitoring) before the requester is enabled.
