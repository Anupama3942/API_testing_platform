# Security design

## Implemented identity and authorization

Registration normalizes and validates email and uses bcryptjs with cost 12. Password validation caps bcrypt input at 72 UTF-8 bytes. Login returns a time-limited HS256 JWT. The API verifies the algorithm, issuer, audience, expiry, and string subject and uses that subject as the account ID. Supported expiry settings are `15m`, `30m`, and `1h`. Registration is limited to five attempts per hour and login to ten per 15 minutes under the existing IP-based limiters.

```mermaid
sequenceDiagram
    participant Client
    participant API as Auth API
    participant DB as PostgreSQL
    participant Monitor as Monitor API
    Client->>API: Submit email and password
    API->>DB: Look up account by email
    DB-->>API: Account and password hash
    API->>API: Verify password and issue expiring JWT
    API-->>Client: Access token and public profile
    Client->>Monitor: Call protected route with Bearer token
    Monitor->>Monitor: Verify JWT and validate input
    Monitor->>DB: Query with verified owner ID
    DB-->>Monitor: Owned result or no match
    Monitor-->>Client: Response or generic error
```

The diagram shows the successful login path. Invalid authentication receives `401`. Resource access uses the verified ID. Monitor row queries include both owner and monitor ID to prevent insecure direct object references (IDOR). Strict schemas reject server-managed fields, and services pass explicit write fields to Prisma. Missing and non-owned monitors are indistinguishable in the API response.

Tokens are bearer credentials. The MVP has no refresh or revocation flow. Account removal is handled inconsistently by the profile and monitor endpoints, as described in the [debt register](TECHNICAL_DEBT.md). Browser token storage and expiration UX require review before frontend auth lands.

## Outbound monitoring

Day 04 validates and stores HTTP(S) URLs without sending requests to them. Only owned or explicitly authorized endpoints may be monitored. Before adding the engine, enforce an approved destination policy on resolved addresses at connection time, validate redirect destinations or disable redirects, and prevent DNS rebinding from bypassing the check. Restrict egress and enforce bounded request duration, response size, redirect count, and concurrency. Exclude ambient credentials and sensitive headers from outbound requests. See the [OWASP SSRF prevention guide](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).

## Secrets, transport, and dependencies

- Keep real environment files ignored and use placeholders in tracked examples. Provision unique private signing material per environment. Treat all `VITE_` values as public.
- Local development uses HTTP on loopback. Require HTTPS for externally accessible clients and APIs, a deliberate CORS allowlist, and least-privilege database access before deployment.
- Review npm audit and Dependabot output. Prisma CLI and Client are pinned to 6.19.3, with patched Effect and DeepmergeTS versions scoped to `@prisma/config@6.19.3`. Review the overrides whenever Prisma changes its dependency pins or a new advisory affects them. The workflow continues to block on high or critical audit findings. See [ADR 0002](adr/0002-prisma-dependency-security-remediation.md).

## Logging, retention, and recovery

Monitor errors use generic client responses. Review startup and database health diagnostics before shipping centralized logs. Keep authorization headers, JWTs, credentials, and sensitive URL paths and queries out of logs. Restrict access to diagnostic data.

Monitor deletion cascades to checks and incident history. Document retention and deletion windows before storing ongoing telemetry. Before deployment, define backup cadence, access, encryption, retention, restoration procedures, and recovery objectives. Validate a restore in an isolated environment.
