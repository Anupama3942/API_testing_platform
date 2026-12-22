# Project scope

The API Monitoring Platform is a personal university project. The 14-day MVP demonstrates configuration, scheduling, availability and response time measurement, incident visibility, and notification on authorized endpoints. See the [development roadmap](DEVELOPMENT_ROADMAP.md) for milestone status.

Through Day 04, the deliverable is a local API and health UI with relational storage, account authentication, and owner-scoped monitor configuration. The monitor status starts at `PENDING`. Active monitors are eligible for future scheduling; creating or enabling a monitor currently sends no requests.

Days 05–14 cover the authenticated UI, scheduled checks, analytics, history, incidents, email, hardening, deployment preparation, and a final demonstration. Use endpoints the operator owns or has explicit permission to monitor.

The SaaS expansion may evaluate multi-tenancy, billing, distributed workers, recovery targets, and production observability. Those capabilities are outside the university baseline.
