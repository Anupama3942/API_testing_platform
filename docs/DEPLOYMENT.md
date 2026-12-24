# Deployment

## Current execution

The MVP runs locally using the [setup guide](../README.md#local-setup). When evaluating the compiled backend, run `npm run build` in `backend` before `npm start`. Configure the frontend API origin at build time. Use `MONITORING_MODE=off` on ordinary deployments.

The GitHub Actions workflow verifies pull requests and branch pushes. Deployment remains a separate, owner-approved activity.

## Proposed topology

```mermaid
flowchart LR
    Browser -->|HTTPS| Edge["TLS entry point"]
    Edge --> UI["Frontend static assets"]
    Edge --> API["Express API service"]
    API --> DB[("Private PostgreSQL")]
    Worker["Future monitoring worker"] --> DB
    Worker --> Egress["Restricted outbound network"]
    API --> Telemetry["Redacted logs and health metrics"]
```

For Day 13, choose a hosting target with the owner, centralize and verify frontend API configuration, and provision separate environment secrets. Build from the lockfiles and test the artifact. Apply reviewed migrations as a separate step to the intended database, verify health and authorization over HTTPS, and confirm logs omit sensitive context. Prepare an artifact rollback and validate database recovery separately because application rollback may leave database changes in place.

This release rejects `MONITORING_MODE=live` before HTTP binds or a worker starts, even when operator grant and egress settings are supplied. Keep ordinary deployments on `off` and use `simulated` only with the isolated database described below. [Day 07B release gate](day-07b-live-monitoring.md)

## Live monitoring egress

These requirements apply to a future approved rollout. The product owner approved bounded authorization for controlled development. The startup gate remains in force until independent security review, deployment verification, and separate activation approval. [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md)

1. Use a dedicated non-production worker environment with a single application instance. Keep `MONITORING_MODE=off` through provisioning and verification.
2. Deny egress by default. Permit only the required trusted DNS resolvers, PostgreSQL service, and TCP port 443 to the exact public IPs listed in the operator grants. Deny internal, loopback, link-local, metadata, and multicast access for check traffic. Confirm that overlays, translations, and transparent proxies cannot route approved check traffic to internal services. Give the process no proxy credentials or environment proxy configuration.
3. Verify the policy with controlled authorized fixtures from the actual worker environment. Confirm both allowed destinations and denied destinations, and verify the allowed peers and normal certificate validation. Local application tests do not verify the deployment firewall.
4. Require exact operator grants and the existing provenance migration for any approved rollout. Treat the egress setting as an operator attestation. Verify the actual network policy independently and keep real values out of the repository. [Grant format and request lifecycle](day-07b-live-monitoring.md)
5. Stop the worker before revoking or changing grants or firewall permissions. To roll back, restart with `MONITORING_MODE=off` after resolving any quarantined operations using the recovery procedure below. Existing check history retains its source.

## Simulation database boundary

For controlled simulation, provision disposable PostgreSQL independently of the ordinary application database. Use a dedicated Linux Unix socket mounted read-only into a network-restricted, non-root application container. PostgreSQL owns `/run/monitoring-simulation` and the socket. Use a dedicated group, directory mode `0750`, socket mode `0770`, SCRAM local authentication, and no TCP listener. Keep the runtime UID distinct from the PostgreSQL UID and remove capabilities that could override filesystem permissions.

The provisioner controls the socket mount and supplies `SIMULATION_DB_NAME`, `SIMULATION_DB_ROLE`, `SIMULATION_DB_PASSWORD`, `SIMULATION_DB_UID`, `SIMULATION_DB_GID`, `SIMULATION_DB_CLUSTER_ID`, and `SIMULATION_DB_RUN_ID` independently of user data. Give the runtime role `USAGE` on the proof schema, `SELECT` on the proof table, and execute permission on `pg_control_system()` to verify cluster identity. The verifier rejects proof schema or table ownership, schema creation privileges, table or column writes, and memberships that confer those capabilities. Keep application and shadow database credentials out of this deployment. See the disposable [isolation fixture](../backend/tests/simulation-isolation.fixture.sql) for the marker contract.

Apply both migrations using the independent provisioner and grant the runtime role only the application table permissions it needs. Set `MONITORING_MODE=simulated` and supply exact operator grants through `MONITORING_GRANTS_JSON` on that deployment. Invalid grants, failed verification, or missing provenance columns block startup before HTTP binds.

Each simulation transaction verifies the pinned socket identity, database, role, cluster, and unexpired proof before application work. A proof or socket mismatch latches the process closed. A restarted database service that replaces the socket requires re-verification through a new application process. The verifier rejects Windows and generic TCP connection strings. Keep the privileged provisioner credentials separate from the compiled application process.

## Recovering quarantine after a database restart or failover

The recovery client binds each ambiguous write to its original PostgreSQL primary and postmaster start time. A restart changes that identity even when the cluster and database are the same. An advisory lock acquired on the replacement primary cannot establish what happened on the previous primary. Quarantine is held in application memory, so a process restart discards its entries. The application has no durable inventory or operator endpoint for clearing them. [Quarantine confirmation design](adr/0003-dedicated-quarantine-confirmation.md)

1. Put the API into maintenance at the traffic boundary and keep the worker off. If scope is uncertain, block all monitor access. Preserve the process and available incident evidence while investigating. Treat any unexpected process exit as a possible loss of quarantine records.
2. Have the database operator establish a single authoritative primary, fence the previous primary from accepting writes, and verify the fate of its application sessions and any prepared transactions. Confirm the selected recovery point and any replication or restore data loss. Seeing no session or lock on the replacement primary alone leaves the original outcome unconfirmed. [PostgreSQL failover](https://www.postgresql.org/docs/18/warm-standby-failover.html), [prepared transactions](https://www.postgresql.org/docs/18/sql-prepare-transaction.html)
3. Reconcile every affected operation using owner-scoped, read-only queries on the authoritative database. Use trusted request or incident records to identify the owner, monitor, and intended change. Check the original monitor ID on creates, compare intended fields on updates, and check monitor and dependent records on deletes. Verify simulated results by their attempt ID and source in the isolated database. A matching name or an absent row alone can be inconclusive, especially after data loss.
4. Record the evidence and disposition for each operation. Keep traffic blocked for any affected scope with an incomplete inventory or unconfirmed outcome, and escalate to the database and application owners. Keep credentials and monitor URLs out of incident notes. Never replay an ambiguous mutation or restart the application to bypass an unresolved quarantine.
5. After the operators have confirmed the outcomes for the affected scope, perform the approved application restart against the verified primary. In simulation, re-establish the provisioner-controlled socket and proof before startup. Check health and owner-scoped reads before restoring traffic. Any further mutation is a new, intentional request.

## Provenance migration

For Phase 02, use only an independently provisioned disposable database. Point `DATABASE_URL` and the shadow URL at that disposable setup in the provisioner shell. Apply the initial migration to a fresh disposable instance, load the legacy fixture, review the new SQL, then apply `20261223090000_add_check_source`. Use `npx prisma migrate deploy` for a migration-tracked environment. Run the fixture verification, `npx prisma generate`, and `npx prisma validate` before starting simulation. The migration uses a five-second lock acquisition budget. See [database design](DATABASE_DESIGN.md#result-provenance) for rollback limits.
