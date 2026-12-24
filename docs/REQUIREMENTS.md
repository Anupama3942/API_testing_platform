# Requirements

Implementation status describes repository behavior. The [testing strategy](TESTING_STRATEGY.md) describes how it is verified.

## Functional requirements

| ID | Requirement | Status |
| --- | --- | --- |
| F01 | Show API and database health and report database unavailability. | Implemented |
| F02 | Register accounts, hash passwords, issue expiring JWTs, and provide a protected profile. | Implemented |
| F03 | Let account holders create, read, update, enable, disable, and delete their monitors. Return the same `404` for missing and non-owned monitors. | Implemented |
| F04 | List only owned monitors, with stable pagination, name search, status filtering, and an explicit activity filter. | Implemented |
| F05 | Provide browser-based authentication, a protected dashboard with current account and monitor summaries, and monitor management. | Authentication and overview implemented. Monitor editing UI is planned for Day 06. |
| F06 | Schedule bounded checks for active monitors, record results, and calculate uptime and response time. | Planned |
| F07 | Show check history and charts, and provide source-separated incident visibility. | Implemented; email notifications remain planned. |

## Non-functional requirements

| Area | Requirement and acceptance evidence |
| --- | --- |
| Security | Derive identity from verified JWTs, scope persistent operations to the owner, validate inputs, and keep errors and logs free of secrets. Verify authorization using two isolated accounts. |
| Reliability | Apply checked-in migrations to a fresh database, preserve cascade semantics, and exercise dependency failure reporting. Future workers need bounded time, size, and concurrency. |
| Maintainability | Keep routes, validation, persistence, UI, and configuration responsibilities distinct. Build from lockfiles and keep actual and planned API contracts separate. |
| Usability | Future authenticated UI must support keyboard navigation, accessible controls, responsive layouts, and explicit loading, empty, error, and expired-session states. |
| Privacy | Limit sensitive data in logs and fixtures. Decide retention, deletion, backup access, and recovery rules before deployment. |
| Performance | Keep list responses bounded and use stable sorting. Define workload targets and measure latency before making capacity claims. |
