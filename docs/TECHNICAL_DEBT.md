# Technical debt register

| Priority | Finding | Follow-up and exit criteria |
| --- | --- | --- |
| On Prisma updates or dependency advisories | Prisma 6.19.3 uses scoped Effect and DeepmergeTS overrides to resolve four prior high-severity audit entries. The overrides replace Prisma's exact transitive pins. | Review removal when upstream pins patched versions. Repeat clean installation, both audit modes, generation, validation, and PostgreSQL tests. Require hosted Linux CI before merge. See [ADR 0002](adr/0002-prisma-dependency-security-remediation.md). |
| Before deployment | Browser routes and the centralized API client need deployment configuration. | Serve the SPA entry point on deep links, set the public API origin, and verify HTTPS and the deployed CORS policy. |
| Before enabling live checks in a deployment | Startup rejects live mode. Bounded authorization is approved for controlled development. Unobserved database authority loss after acknowledgement can conceal a subsequent revocation during a permit's remaining lifetime. | Independently review [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md), verify [default-deny egress](DEPLOYMENT.md#live-monitoring-egress), and obtain separate activation approval. |
| Before a wider monitoring rollout | Reservations are process-local, and live analytics require explicit `LIVE` predicates. Legacy checks remain `UNKNOWN`. | Verify hosted CI and address distributed claims, retention, and tenant quotas before increasing scope. |
| Before multiple workers or sustained history | Day 07 uses process-local claims and retains persisted check history. A one-minute monitor can generate 1,440 rows daily. | Define durable claims and retention, measure representative query load, and review schema or cleanup changes separately. |
| Before unattended or automatic mutation retries | Monitor creation has no server-side idempotency key. A matching name can help review an ambiguous failure, but cannot establish which write created the record. | Day 06 requires reconciliation and a deliberate retry. Review an idempotency contract if automatic retry becomes necessary. |

## Resolved

- **Hardcoded frontend API URLs.** The Day 05 client validates `VITE_API_BASE_URL` and shares it across authentication, monitor, and health requests.

- **Health check effect lint errors.** Both health cards now derive loading from the latest request attempt. The shared hook cancels obsolete requests and records success or failure when an active request settles. `npm run lint` and `npm run build` passed locally, and the CI lint step is blocking again.
- **Tracked backend dependencies.** Commit `8cedd46` removed the generated dependency files from Git tracking. Clean installs use the backend lockfile.
- **Baseline Prisma advisories.** The four original high-severity package entries cleared in both audit modes after applying the [Prisma remediation](adr/0002-prisma-dependency-security-remediation.md). Override maintenance and hosted Linux verification remain tracked above.
- **Deleted-account tokens and sensitive HTTP caching.** A shared guard verifies account existence before protected handlers run, and auth and monitor routes send `Cache-Control: no-store`. The [security design](SECURITY_DESIGN.md) records the remaining in-flight deletion, token revocation, and cache-control limits.
