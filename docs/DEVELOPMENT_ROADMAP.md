# Development roadmap

“Implemented” describes repository behavior. Verification evidence is recorded separately in the [testing strategy](TESTING_STRATEGY.md).

| Day | Milestone | Status and evidence |
| --- | --- | --- |
| 01 | Project setup and health APIs | Implemented. Express routes and the frontend health UI exist. |
| 02 | Database design and Prisma | Implemented. PostgreSQL models, Prisma client integration, and initial migration exist. |
| 03 | User authentication | Implemented. Registration, JWT login, and protected profile exist. |
| 04 | Monitor Management CRUD | Implemented. Five owner-scoped routes and a local integration suite exist. |
| 05 | Dashboard and Authentication UI | Implemented. Registration, sign-in, a protected overview, and a not-found route. See the [Day 05 guide](day-05-dashboard-auth-ui.md). |
| 06 | Monitor Management Frontend | Implemented. Protected configuration CRUD, search, filters, pagination, and activity controls. See the [Day 06 guide](day-06-monitor-management-ui.md). |
| 07 | Automatic Monitoring Engine | Controlled worker, source-aware scheduling, and durable simulated results on verified disposable PostgreSQL. Ordinary deployments keep the worker off. See the [Day 07 guide](day-07-monitoring-engine.md). |
| 08 | Uptime and Response Time Analytics | Implemented (combined with Day 09 history and chart). Authenticated overview, monitor analytics, paginated check history, strict provenance separation, `observedSuccessRate` semantics, and accessible SVG trend chart. Deployable `LIVE` monitoring remains disabled; owner manual QA pending. See the [Day 08 contract](day-08-monitoring-analytics.md) and [manual QA guide](DAY08_MANUAL_QA_GUIDE.md). |
| 09 | Monitoring History and Charts | Delivered within Day 08 scope on `feature/monitoring-analytics` (pending owner review and merge). |
| 10 | Incident Management | Implemented read-only list/detail APIs and UI. Transitions are atomic with check persistence and strictly source-separated; deployable LIVE remains gated. See the [incident API contract](API_SPECIFICATION.md#incident-management). |
| 11 | Email Notifications | Planned. Live notifications require explicit `LIVE` evidence. |
| 12 | Testing and Security Hardening | Planned milestone. Earlier integration coverage already exists. |
| 13 | Deployment and CI/CD | Planned milestone. Foundation provides initial CI configuration. |
| 14 | Documentation and Final Presentation | Planned milestone. Foundation documentation is available for iteration. |

See the [testing strategy](TESTING_STRATEGY.md) for executable checks, the [security design](SECURITY_DESIGN.md) for the Day 07 gate, and the [debt register](TECHNICAL_DEBT.md) for work that should be addressed before later milestones.
