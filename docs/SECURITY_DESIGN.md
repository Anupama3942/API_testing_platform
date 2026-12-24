# Security design

## Implemented identity and authorization

Registration normalizes and validates email and uses bcryptjs with cost 12. Password validation caps bcrypt input at 72 UTF-8 bytes. Login returns a time-limited HS256 JWT. The API verifies the signature, algorithm, issuer, audience, and expiry. It requires a finite expiration claim and a UUID subject. Supported expiry settings are `15m`, `30m`, and `1h`. Registration is limited to five attempts per hour and login to ten per 15 minutes under the existing IP-based limiters.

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
    Monitor->>Monitor: Set no-store and verify JWT claims
    alt Missing or invalid token
        Monitor-->>Client: 401
    else Verified token
        Monitor->>DB: Look up account by primary key
        alt Account missing
            Monitor-->>Client: 401 User account unavailable
        else Account lookup fails
            Monitor-->>Client: 500 Internal server error
        else Account exists
            Monitor->>DB: Query with verified owner ID
            DB-->>Monitor: Owned result or no match
            Monitor-->>Client: Response or generic error
        end
    end
```

The guard verifies credentials before doing any account lookup. It adds one indexed read for each valid monitor request and selects only the account ID. For `/api/auth/me` the guard loads the public profile in one read and passes it to the controller. Request-local identity is set only after the account is found, and no cross-request account cache is used. Failed lookups return a generic `500` and log a fixed message. Monitor row queries still use the verified owner and monitor ID to prevent insecure direct object references (IDOR). Strict schemas reject server-managed fields, and missing and non-owned monitors remain indistinguishable in the API response.

Tokens are bearer credentials. Account deletion blocks future protected requests when the account lookup observes the deletion. A request that has already passed the guard can continue; ownership checks and database constraints still apply, and concurrent deletion can change its outcome. The MVP has no refresh flow or way to revoke an individual token for an existing account.

The frontend keeps its access token in memory and verifies the public profile before committing the session. Reload, sign-out, client-observed expiry, and a protected `401` clear the session and discard protected data. The client only uses Bearer headers for approved protected requests on the validated API origin, rejects redirects, and avoids credential storage. The browser expiry timer is a UI mechanism; backend JWT and ownership checks remain authoritative. In-memory tokens can still be exposed by script execution in the app's origin.

## Sensitive response caching

The API sets `Cache-Control: no-store` on the auth and monitor route scopes before CORS, parsing, rate limiting, or authentication can send a response. This includes login tokens, account and monitor data, and error or empty responses. Public health routes keep their existing cache behavior. `no-store` instructs compliant HTTP caches to avoid storing the exchange. It cannot erase copies already stored or control application-managed storage, logs, or noncompliant intermediaries. See [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2.5).

## Outbound monitoring

Day 04 validates and stores HTTP(S) URLs without sending requests to them. Only owned or explicitly authorized endpoints may be monitored. Before adding a real transport, enforce an approved destination policy on resolved addresses at connection time, disable redirects, and prevent DNS rebinding from bypassing the check. Restrict egress and bound request duration, response size, and concurrency. Exclude ambient credentials and sensitive headers from outbound requests. See the [OWASP SSRF prevention guide](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).

Ordinary deployments leave the worker off. Simulated mode uses separate operator fixture grants and an independently provisioned PostgreSQL socket with per-transaction proof verification. The application rejects explicit live mode before starting the listener or a worker. Controlled tests exercise the same live policy requirements for the exact monitor ID, owner, URL, and method. The transport validates the full DNS answer set, pins the IP, checks the actual peer and TLS certificate, and rechecks the grant before HTTP. Redirects, ambient proxies, cookies, authorization headers, and bodies are excluded from live requests and results. [Day 07B controls](day-07b-live-monitoring.md)

In the controlled live path, the worker issues a single-use permit after the database acknowledges the account and monitor authorization transaction. The 750 ms budget includes the database work. A previously authorized attempt may still be submitted within that window after an out-of-band revocation. Unobserved authority loss can conceal a later revocation. Detected authorization failure and uncertainty produce no LIVE result. Approval covers controlled development and leaves the deployable startup gate in place. [ADR 0004](adr/0004-bounded-live-dispatch-authorization.md)

The operator must deploy and verify default-deny egress for the worker before activation. Application address checks cannot prove that the surrounding network lacks transparent proxies, translations, or private routes to apparently public addresses. [Live monitoring egress](DEPLOYMENT.md#live-monitoring-egress)

Only explicit `LIVE` results may feed future live uptime, latency, history, incidents, reports, or notifications. Both sides of the uptime ratio exclude `SIMULATED` and `UNKNOWN`. A monitor with no eligible checks has no verified availability data. The runtime simulation writer and ordinary seed cannot create `LIVE` results.

## Secrets, transport, and dependencies

- Keep real environment files ignored and use placeholders in tracked examples. Provision unique private signing material per environment. Treat all `VITE_` values as public.
- Local development uses HTTP on loopback. Require HTTPS for externally accessible clients and APIs, a deliberate CORS allowlist, and least-privilege database access before deployment.
- Review npm audit and Dependabot output. Prisma CLI and Client are pinned to 6.19.3, with patched Effect and DeepmergeTS versions scoped to `@prisma/config@6.19.3`. Review the overrides whenever Prisma changes its dependency pins or a new advisory affects them. The workflow continues to block on high or critical audit findings. See [ADR 0002](adr/0002-prisma-dependency-security-remediation.md).

## Logging, retention, and recovery

Monitor errors use generic client responses. Review startup and database health diagnostics before shipping centralized logs. Keep authorization headers, JWTs, credentials, and sensitive URL paths and queries out of logs. Restrict access to diagnostic data.

Monitor deletion cascades to checks and incident history. Document retention and deletion windows before storing ongoing telemetry. Before deployment, define backup cadence, access, encryption, retention, restoration procedures, and recovery objectives. Validate a restore in an isolated environment.

The monitor workspace presents the cascade consequence before confirmation and offers disabling to retain history. Destination URLs appear only in configuration forms. The client restricts monitor calls to the configured API origin and validates item IDs. If a write response is lost, the UI requires a server check before a deliberate retry. Browser-side cancellation can discard a result after logout or navigation even when the server has already applied the write.
