# ADR 0003 — Dedicated PostgreSQL connections for quarantine confirmation

Day 07A uses node-postgres 8.23.1 exclusively for confirming ambiguous monitor mutations and simulated check writes. Prisma 6.19.3 continues to run application reads, writes, migrations, and startup verification.

The Prisma interactive transaction deadline did not bound a stalled PostgreSQL response. A driver socket timeout returned an error but retained client sockets under repeated stalls, including after Prisma disconnected. An isolated node-postgres probe against disposable PostgreSQL closed the application-owned socket on each stalled attempt, and a subsequent healthy connection succeeded.

Confirmation opens at most four short-lived connections, with at most 24 waiting attempts and a 500 ms queue deadline. A connection has a 500 ms startup deadline and a 1.2 second deadline for startup, the read-only transaction, and commit acknowledgement. On every exit the application destroys its socket and waits for its close event before returning capacity. PostgreSQL separately bounds lock, statement, and idle transaction time.

The Prisma writer records the primary database identity before it dispatches a write. The confirmation must match the cluster identifier, postmaster start time, database, and role. It then reacquires the original transaction fences and performs a parameterized authoritative read in the same transaction. Socket closure, errors, or a missing identity leave the entry quarantined. This intentionally fails closed across database restarts and failovers: entries tied to the earlier primary need operational reconciliation. Recovery never replays a write.

Use the [deployment recovery procedure](../DEPLOYMENT.md#recovering-quarantine-after-a-database-restart-or-failover) to fence the previous primary and verify ambiguous writes before recovery. The in-memory quarantine has no automatic clear operation. Application restart is safe only after reconciliation and operator approval for the affected scope.

Ordinary confirmation derives its endpoint, credentials, and schema from the application database URL. Remote TLS is certificate-verified unless the URL explicitly disables TLS. Local fallback requires a loopback peer that explicitly declined TLS. Unsupported URL options leave confirmation unavailable while Prisma continues to handle application traffic. The isolated simulation client uses the provisioned Unix socket and rechecks the shared filesystem, database identity, run marker, and proof privilege checks on each connection. A rejected proof remains rejected for the lifetime of the process.

Removing the dedicated transport would reopen the socket stall failure. Revisit it when an approved Prisma version or driver can reliably reclaim stalled sockets and demonstrate that behavior under repeated real PostgreSQL stalls.
