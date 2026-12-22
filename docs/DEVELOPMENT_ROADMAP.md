# Development roadmap

Status reflects the `feature/monitor-management` baseline at `431a90c`. “Implemented” describes repository behavior. It does not certify a build, a test run, or deployment readiness.

| Day | Milestone | Status and evidence |
| --- | --- | --- |
| 01 | Project setup and health APIs | Implemented. Express routes and the frontend health UI exist. |
| 02 | Database design and Prisma | Implemented. PostgreSQL models, Prisma client integration, and initial migration exist. |
| 03 | User authentication | Implemented. Registration, JWT login, and protected profile exist. |
| 04 | Monitor Management CRUD | Implemented. Five owner-scoped routes and a local integration suite exist. |
| 05 | Dashboard and Authentication UI | Planned |
| 06 | Monitor Management Frontend | Planned |
| 07 | Automatic Monitoring Engine | Planned |
| 08 | Uptime and Response Time Analytics | Planned |
| 09 | Monitoring History and Charts | Planned |
| 10 | Incident Management | Planned |
| 11 | Email Notifications | Planned |
| 12 | Testing and Security Hardening | Planned milestone. Earlier integration coverage already exists. |
| 13 | Deployment and CI/CD | Planned milestone. Foundation provides initial CI configuration. |
| 14 | Documentation and Final Presentation | Planned milestone. Foundation documentation is available for iteration. |

See the [testing strategy](TESTING_STRATEGY.md) for executable checks, the [security design](SECURITY_DESIGN.md) for the Day 07 gate, and the [debt register](TECHNICAL_DEBT.md) for work that should be addressed before later milestones.
