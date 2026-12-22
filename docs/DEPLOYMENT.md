# Deployment

## Current execution

The MVP runs locally using the [setup guide](../README.md#local-setup). When evaluating the compiled backend, run `npm run build` in `backend` before `npm start`. This starts the freshly emitted API. The production frontend bundle will still contain the current hardcoded local health URLs until centralized API configuration is implemented.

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

The worker stays disabled until its outbound destination enforcement, operational limits, and alerting have been designed and tested. See the [security design](SECURITY_DESIGN.md).
