# Technical debt register

| Priority | Finding | Follow-up and exit criteria |
| --- | --- | --- |
| On Prisma updates or dependency advisories | Prisma 6.19.3 uses scoped Effect and DeepmergeTS overrides to resolve four prior high-severity audit entries. The overrides replace Prisma's exact transitive pins. | Review removal when upstream pins patched versions. Repeat clean installation, both audit modes, generation, validation, and PostgreSQL tests. Require hosted Linux CI before merge. See [ADR 0002](adr/0002-prisma-dependency-security-remediation.md). |
| Before frontend API integration or deployment | `App.tsx` and `DatabaseStatus.tsx` hardcode `http://127.0.0.1:5000`. The public `VITE_API_BASE_URL` template documents a future setting. | Route API requests through a typed client, validate the public base URL, and verify local and deployed configurations. |
| Before broader exposure | After account deletion, a token can still reach monitor routes until expiry. The Day 04 review observed a sanitized create error and an empty list, while the profile rejects the unavailable account. Authenticated monitor responses also omit an explicit `Cache-Control: no-store` policy. | Align unavailable-account handling, add regression coverage, and define a cache policy for authenticated responses. |
| Before enabling outbound checks | CRUD validates URL format and stores the destination. The runtime destination and egress policy has yet to be implemented. | Test the controls in the [security design](SECURITY_DESIGN.md#outbound-monitoring) before enabling a worker. |

## Resolved

- **Health check effect lint errors.** Both health cards now derive loading from the latest request attempt. The shared hook cancels obsolete requests and records success or failure when an active request settles. `npm run lint` and `npm run build` passed locally, and the CI lint step is blocking again.
- **Tracked backend dependencies.** Commit `8cedd46` removed the generated dependency files from Git tracking. Clean installs use the backend lockfile.
- **Baseline Prisma advisories.** The four original high-severity package entries cleared in both audit modes after applying the [Prisma remediation](adr/0002-prisma-dependency-security-remediation.md). Override maintenance and hosted Linux verification remain tracked above.
