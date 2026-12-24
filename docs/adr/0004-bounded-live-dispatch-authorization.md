# ADR 0004 — Bounded live dispatch authorization

Accepted for controlled Day 07B development. The product owner approved a limited revocation window for an already authorized attempt. The deployable application still rejects `MONITORING_MODE=live` before HTTP binding or worker startup. This decision grants no deployment or activation approval.

## Decision

After DNS and TLS preparation, the worker requests one authorization for the exact account, monitor, active configuration, source-specific scheduling state, attempt, endpoint, HTTP method, and operator grant. PostgreSQL checks account existence and the owner-scoped monitor snapshot under short-lived row locks and the existing monitor advisory fence. Those locks order the decision against conflicting writes during the database transaction. The transaction must return a successful acknowledgement before the worker can issue a permit. DNS, TLS, local HTTP submission, and response waiting happen outside that transaction.

The permit is process-local and single-use. Its monotonic deadline is 750 ms from the start of authorization, including database acquisition, queries, and acknowledgement. The existing check deadline can shorten that window. An attempt can request authorization once. The transport revalidates the grant and connected peer, consumes the permit, and submits the request synchronously in the same turn. An expired, consumed, cancelled, mismatched, detectably stale, or uncertain decision denies submission. The four underlying authorization slots have no wait queue. A pending database operation retains its slot until the client settles, even when the caller has timed out. Shutdown cancels attempts and drains pending operations within the existing shutdown procedure.

## Revocation and failure semantics

A committed revocation visible to the authoritative read, or a conflicting lock encountered during that read, denies authorization. A database revocation ordered after the decision may leave one already authorized attempt eligible for local submission within the original deadline. Locally observed invalidation, loss of the current grant, quarantine, and shutdown still invalidate an unused permit. The persistence path rechecks the snapshot and retains its existing ownership, provenance, fencing, and quarantine protections.

An errored transaction or missing acknowledgement yields no permit. After acknowledgement, unobserved loss of database authority can prevent the worker from learning about a later revocation. The worker may still consume the previously acknowledged permit within its remaining budget. Deployment therefore requires one verified authoritative primary, with old primaries fenced and a recovery point that preserves acknowledged revocations. A promoted database that has lost acknowledged revocations defeats the authoritative-read assumption. The 750 ms budget bounds the local authorization decision under the worker's monotonic clock. It provides neither a wall-clock network delivery deadline nor a strict immediate revocation guarantee.

Local submission hands the request to the HTTP stack. The operating system and network may deliver buffered bytes later, and process, database, or transport failure around submission can leave delivery uncertain. Revocation and cancellation cannot recall those bytes. The worker never reuses an attempt or automatically replays an uncertain submission. Authorization denial and uncertain authorization produce no LIVE availability row. A later independently authorized scheduled check has its own attempt ID and decision. [Node.js HTTP request events](https://nodejs.org/api/http.html#event-finish)

## Deployment and future gateway

Live deployment requires independent security review, independently verified default-deny egress, and separate product-owner activation approval. Continue to require exact operator authorization and the existing destination, TLS, concurrency, and provenance controls. The controlled MVP assumes a single worker. [Deployment prerequisites](../DEPLOYMENT.md#live-monitoring-egress)

A future gateway can order effective revocation and local submission at the same authority if it owns the only route to monitored endpoints. It would need durable revocation ordering and an egress fence that excludes a previous gateway before failover. A gateway that independently reads PostgreSQL and sends requests retains a database-to-network boundary. Gateway acknowledgement can define when revocation becomes effective for new submissions. External delivery can still be uncertain.
