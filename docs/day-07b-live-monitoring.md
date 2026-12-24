# Day 07B — Live transport and release gate

Ordinary deployments start with `MONITORING_MODE=off`. The application rejects `MONITORING_MODE=live` with `LIVE_MONITORING_UNAVAILABLE` before binding HTTP or starting a worker. Operator grant and egress settings cannot enable live startup. Explicit simulated mode still requires the independently verified Day 07A database boundary. Monitor creation and edits store configuration only.

The live transport, scheduler integration, and provenance rules below are exercised by controlled fixtures. The deployable application starts only the simulated monitoring worker after verification.

## Operator grants for controlled live fixtures

The policy requires explicit permission for the exact endpoint and method. Independent default-deny egress verification remains a prerequisite for any future rollout. The operator attestation confirms an operator setting and cannot certify firewall rules. [Future deployment requirements](DEPLOYMENT.md#live-monitoring-egress)

The policy under test accepts up to 20 grants through `MONITORING_LIVE_GRANTS_JSON`. Each grant names one monitor, the owning account, the exact canonical URL, the method, and up to 16 approved public addresses. This example uses a reserved name and address and is deliberately rejected by the live validator.

```json
[
  {
    "monitorId": "00000000-0000-4000-8000-000000000001",
    "userId": "00000000-0000-4000-8000-000000000002",
    "url": "https://api.example/health",
    "method": "HEAD",
    "addresses": ["192.0.2.10"]
  }
]
```

The policy accepts canonical HTTPS DNS names on the default port and paths made of plain ASCII letters, digits, dots, slashes, underscores, tildes, or hyphens. It rejects credentials, query strings, fragments, encoded or ambiguous paths, IP literals, and special-use names. A configured grant is immutable for the lifetime of its policy instance. DNS changes outside the approved address list deny dispatch.

## Request and result lifecycle

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant D as PostgreSQL
    participant T as Live transport
    participant E as Authorized endpoint
    S->>D: Select due monitors using LIVE history
    S->>S: Verify operator grant and reserve a slot
    S->>D: Reject stale candidates before connecting
    S->>T: Prepare GET or HEAD within the attempt deadline
    T->>T: Resolve A and AAAA and validate every address
    T->>E: Connect directly to one pinned IP
    T->>T: Verify the connected peer and TLS certificate
    T->>S: Request authorization for this attempt
    S->>D: Check current account and monitor within a short transaction
    D-->>S: Acknowledge completion and release locks
    S-->>T: Issue one permit with remaining validity
    T->>T: Recheck the execution, grant and peer and consume the permit
    T->>E: Submit one request
    E-->>T: Response headers
    T-->>S: Close the socket and return the status
    S->>D: Recheck snapshot and write LIVE check and projection atomically
```

The scheduler allows four jobs globally, two per account, and one per destination hostname. Each attempt has one deadline of at most five seconds and accepts at most 8 KiB of response headers. The transport uses a fresh TLS connection and HTTP/1.1, with no redirects, proxies, or further connection attempts. It discards the body on receipt of the headers. Request timing uses the monotonic clock from transport start through header processing and socket cleanup. A 3xx response is `DOWN / REDIRECT_REFUSED` even when the configured status matches. Timeouts and connection or parser failures use fixed diagnostics without a status or latency value. Unapproved DNS answers, invalid peers, failed TLS verification, and revoked grants produce no result. Cancellation discards the outcome and releases the socket.

### Dispatch authorization boundary

DNS and TLS finish before the final database transaction starts. The guard has a 750 ms monotonic budget within the attempt, including acquisition, database checks, and acknowledgement. It admits up to four underlying Prisma operations without a queue. The account and owner-scoped monitor locks and advisory fence last through the database decision. The worker issues a permit only after the successful acknowledgement. A database operation that outlasts the caller retains its slot until Prisma settles.

A permit binds the account, monitor, configuration, attempt, endpoint, method, and operator grant. The transport consumes it once immediately before local submission and rechecks the connected peer and grant. Local invalidation, quarantine, cancellation, shutdown, and expiry still prevent submission. A conflicting revocation at the decision denies the permit. An out-of-band revocation after acknowledgement can leave one already authorized attempt eligible within the remaining budget. The result writer still rejects stale state.

Database failure or lost acknowledgement during authorization produces no permit or LIVE result. Unobserved authority loss after acknowledgement can conceal a later revocation within the approved window. Failure near submission can leave external delivery uncertain. The worker cannot recall submitted bytes and never replays the same attempt. The product owner approved this contract for controlled development. The release gate still requires independent review, deployment verification, and separate approval before activation. [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md)

The existing write fences protect the status projection and result row. An ambiguous commit uses the existing quarantine confirmation path, including the attempt ID, owner, and source. The scheduler reads completed checks from its own source. Use `source = LIVE` for both the numerator and denominator of verified uptime and for verified latency. No analytics API, incidents, or notifications are introduced. [Database design](DATABASE_DESIGN.md#result-provenance)

## Future deployment limits

The design assumes a single worker. Cancellation and admission limits are process-local. The transport validates address families and excludes special-purpose address ranges. The surrounding network controls reachability via routes, translations, and transparent proxies. A verified egress allowlist remains mandatory for any future activation. [IANA IPv4 registry](https://www.iana.org/assignments/iana-ipv4-special-registry) · [IANA IPv6 registry](https://www.iana.org/assignments/iana-ipv6-special-registry)
