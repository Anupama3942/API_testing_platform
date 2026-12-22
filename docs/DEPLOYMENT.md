# Deployment

## Current execution

The MVP runs locally using the [setup guide](../README.md#local-setup). When evaluating the compiled backend, run `npm run build` in `backend` before `npm start`. Configure the frontend API origin at build time. Keep `MONITORING_MODE=off` for ordinary deployments. A controlled simulation uses one API instance with separate fixture grants.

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

Real outbound checking stays disabled until its destination enforcement and egress controls have been independently verified and approved. Stop the simulated worker by setting `MONITORING_MODE=off` and restarting the API. Stop the old instance before starting its replacement. See the [security design](SECURITY_DESIGN.md) and [Day 07 configuration](day-07-monitoring-engine.md#operator-configuration).
