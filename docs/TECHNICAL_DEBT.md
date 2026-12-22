# Technical debt register

| Priority | Finding | Follow-up and exit criteria |
| --- | --- | --- |
| Before passing the dependency gate | The Day 04 review reported four high-severity npm audit entries in the Prisma CLI/configuration dependency chain. The audit's suggested Prisma update crossed a major version. | Recheck the audit and runtime reachability. Plan a compatible fix for review and retain the blocking gate. See the [security design](SECURITY_DESIGN.md#secrets-transport-and-dependencies). |
| Before frontend API integration or deployment | `App.tsx` and `DatabaseStatus.tsx` hardcode `http://127.0.0.1:5000`. The public `VITE_API_BASE_URL` template documents a future setting. | Route API requests through a typed client, validate the public base URL, and verify local and deployed configurations. |
| Separate Git cleanup | `git ls-files -- 'backend/node_modules/**'` counts **1,316** tracked files. Ignore rules are already present. | In a dedicated, reviewed change, remove only those generated files from Git tracking while retaining local installs. Confirm lockfile installs, rules, and counts on a clean checkout. Avoid mixing generated-file removal with feature changes. |
| Before broader exposure | After account deletion, a token can still reach monitor routes until expiry. The Day 04 review observed a sanitized create error and an empty list, while the profile rejects the unavailable account. Authenticated monitor responses also omit an explicit `Cache-Control: no-store` policy. | Align unavailable-account handling, add regression coverage, and define a cache policy for authenticated responses. |
| Before enabling outbound checks | CRUD validates URL format and stores the destination. The runtime destination and egress policy has yet to be implemented. | Test the controls in the [security design](SECURITY_DESIGN.md#outbound-monitoring) before enabling a worker. |

## Resolved

- **Health check effect lint errors.** Both health cards now derive loading from the latest request attempt. The shared hook cancels obsolete requests and records success or failure when an active request settles. `npm run lint` and `npm run build` passed locally, and the CI lint step is blocking again.
