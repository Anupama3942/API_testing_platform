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

Real outbound checking stays disabled until its destination enforcement and egress controls have been independently verified and approved. See the [security design](SECURITY_DESIGN.md) and [Day 07 configuration](day-07-monitoring-engine.md#operator-configuration).

## Simulation database boundary

For controlled simulation, provision disposable PostgreSQL independently of the ordinary application database. Use a dedicated Linux Unix socket mounted read-only into a network-restricted, non-root application container. PostgreSQL owns `/run/monitoring-simulation` and the socket. Use a dedicated group, directory mode `0750`, socket mode `0770`, SCRAM local authentication, and no TCP listener. Keep the runtime UID distinct from the PostgreSQL UID and remove capabilities that could override filesystem permissions.

The provisioner controls the socket mount and supplies `SIMULATION_DB_NAME`, `SIMULATION_DB_ROLE`, `SIMULATION_DB_PASSWORD`, `SIMULATION_DB_UID`, `SIMULATION_DB_GID`, `SIMULATION_DB_CLUSTER_ID`, and `SIMULATION_DB_RUN_ID` independently of user data. The runtime role has no administrative memberships and no ability to modify or replace the provisioner-owned `monitoring_isolation.run_proof` marker. It gets only the required marker privileges and execute permission on `pg_control_system()` to verify the cluster identity. Keep application and shadow database credentials out of this deployment. See the disposable [isolation fixture](../backend/tests/simulation-isolation.fixture.sql) for the marker contract.

Apply both migrations using the independent provisioner and grant the runtime role only the application table permissions it needs. Set `MONITORING_MODE=simulated` and supply exact operator grants through `MONITORING_GRANTS_JSON` on that deployment. Invalid grants, failed verification, or missing provenance columns block startup before HTTP binds.

Each simulation transaction verifies the pinned socket identity, database, role, cluster, and unexpired proof before application work. A proof or socket mismatch latches the process closed. A restarted database service that replaces the socket requires re-verification through a new application process. The verifier rejects Windows and generic TCP connection strings. Keep the privileged provisioner credentials separate from the compiled application process.

## Provenance migration

For Phase 02, use only an independently provisioned disposable database. Point `DATABASE_URL` and the shadow URL at that disposable setup in the provisioner shell. Apply the initial migration to a fresh disposable instance, load the legacy fixture, review the new SQL, then apply `20261223090000_add_check_source`. Use `npx prisma migrate deploy` for a migration-tracked environment. Run the fixture verification, `npx prisma generate`, and `npx prisma validate` before starting simulation. The migration uses a five-second lock acquisition budget. See [database design](DATABASE_DESIGN.md#result-provenance) for rollback limits.
