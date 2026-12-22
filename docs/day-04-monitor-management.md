# Day 04 — Monitor Management

Authenticated users can create, list, retrieve, edit, enable, disable, and delete their monitors. The list supports pagination, name search, and status and activity filters. Day 04 stores monitor configuration. Measurement and scheduling belong to the future monitoring engine.

## API

Send the access token returned by `POST /api/auth/login` as `Authorization: Bearer {{accessToken}}`. Send JSON with `Content-Type: application/json` for `POST` and `PATCH`. Paths below are relative to the backend, which defaults to `http://127.0.0.1:5000`.

Monitor responses include `Cache-Control: no-store`, including errors and empty deletion responses.

| Method | Path | Success | Behavior |
| --- | --- | --- | --- |
| `POST` | `/api/monitors` | `201` | Create a monitor for the caller with status `PENDING`. |
| `GET` | `/api/monitors` | `200` | List the caller’s monitors with filters and pagination. |
| `GET` | `/api/monitors/:id` | `200` | Return an owned monitor. |
| `PATCH` | `/api/monitors/:id` | `200` | Change supplied editable fields, including `isActive`. |
| `DELETE` | `/api/monitors/:id` | `204` | Permanently delete an owned monitor, its checks, and its incidents. The response has an empty body. |

### Request and response examples

`POST /api/monitors`

```json
{
  "name": "Local Health API",
  "url": "http://127.0.0.1:5000/api/health"
}
```

`201 Created`

```json
{
  "success": true,
  "message": "Monitor created",
  "data": {
    "id": "683c9970-527b-47bf-9dac-8c296a99eb7b",
    "userId": "c9b7e78a-14a5-4d17-a8c8-c3a3250f0741",
    "name": "Local Health API",
    "url": "http://127.0.0.1:5000/api/health",
    "method": "GET",
    "interval": 60,
    "timeout": 5000,
    "expectedStatus": 200,
    "status": "PENDING",
    "isActive": true,
    "createdAt": "2026-12-22T04:00:00.000Z",
    "updatedAt": "2026-12-22T04:00:00.000Z"
  }
}
```

`GET /api/monitors/683c9970-527b-47bf-9dac-8c296a99eb7b` returns `200` with `success` and the same monitor object in `data`.

`PATCH /api/monitors/683c9970-527b-47bf-9dac-8c296a99eb7b`

```json
{
  "isActive": false,
  "timeout": 7500
}
```

The `200` response includes `message: "Monitor updated"` and the full updated monitor in `data`. Changing the URL, method, timeout, or expected HTTP status resets the monitor's status to `PENDING`. Repeating the current value or editing only name, interval, or activity preserves its status.

`GET /api/monitors?page=1&limit=10&search=local&status=PENDING&isActive=false` returns matching monitor objects in `data`. An empty `200` list response looks like this.

```json
{
  "success": true,
  "data": [],
  "pagination": {
    "page": 1,
    "limit": 10,
    "total": 0,
    "totalPages": 0
  }
}
```

`DELETE /api/monitors/683c9970-527b-47bf-9dac-8c296a99eb7b` returns `204 No Content`. A later request for that ID returns the same `404` used for a monitor owned by someone else.

```json
{
  "success": false,
  "message": "Monitor unavailable"
}
```

`400` responses for validation failures include `errors` with `field` and `message` entries. Malformed JSON returns a generic `400` response. Missing or invalid authentication returns `401`, as does a verified token for an unavailable account. Failed account lookups and other unexpected errors return a generic `500` response.

## Validation

| Editable body field | Rule | Create default |
| --- | --- | --- |
| `name` | Trimmed string, 2–100 characters, with no null characters | Required |
| `url` | Trimmed absolute HTTP or HTTPS URL, at most 2,048 characters, with no embedded credentials | Required |
| `method` | `GET` or `HEAD` | `GET` |
| `interval` | Integer, 60–3,600 seconds | `60` |
| `timeout` | Integer, 1,000–30,000 milliseconds | `5000` |
| `expectedStatus` | Integer, 200–599 | `200` |
| `isActive` | JSON boolean | `true` |

Create and update reject unknown fields, including `id`, `userId`, `status`, `createdAt`, and `updatedAt`. Provide at least one editable field in a `PATCH`. Each `:id` must be a UUID.

| List query parameter | Rule | Default |
| --- | --- | --- |
| `page` | Positive safe integer | `1` |
| `limit` | Integer, 1–100 | `10` |
| `search` | Trimmed, at most 100 characters, case-insensitive name substring, with no null characters | No filter |
| `status` | `UP`, `DOWN`, or `PENDING` | No filter |
| `isActive` | Exact string `true` or `false` | No filter |

List filters combine with AND. An empty search has no effect. Supply each parameter once. Records sort by `createdAt` descending, then `id` descending. `total` counts all owned records that match the filters. `totalPages` is zero when `total` is zero. Requests beyond the last page return an empty `data` array with the requested page and matching totals.

## Architecture and ownership

```mermaid
flowchart LR
    Client --> Router[Monitor routes]
    Router --> Auth[JWT and account verification middleware]
    Auth --> Controller[Monitor controller]
    Controller --> Zod[Monitor validators]
    Controller --> Service[Monitor service]
    Service --> Prisma[Shared Prisma client]
    Prisma --> Postgres[(PostgreSQL)]
```

```mermaid
sequenceDiagram
    participant Client
    participant Route as Monitor route
    participant Auth as JWT middleware
    participant Controller
    participant Validator as Zod validator
    participant Service
    participant DB as Prisma / PostgreSQL
    Client->>Route: POST /api/monitors
    Route->>Auth: Verify Bearer token and claims
    alt Invalid or missing token
        Auth-->>Client: 401
    else Verified token
        Auth->>DB: Look up account ID
        alt Missing account
            Auth-->>Client: 401 User account unavailable
        else Database failure
            Auth-->>Client: 500 Internal server error
        else Account exists
            Auth->>Route: Set res.locals.userId
            Route->>Controller: Parse JSON and pass authenticated context
            Controller->>Validator: Validate monitor body
            alt Invalid monitor configuration
                Controller-->>Client: 400
            else Valid configuration
                Controller->>Service: Create with verified userId and validated fields
                Service->>DB: Insert monitor with status PENDING
                DB-->>Service: Created record
                Service-->>Controller: Created monitor
                Controller-->>Client: 201 Created
            end
        end
    end
```

The auth middleware performs one indexed account lookup after token validation and exposes the confirmed account ID through `res.locals.userId`. The service takes ownership from that value. List and count use the same owner and filter conditions in one database snapshot. Single-record reads, updates, and deletes include both the monitor and owner IDs in their Prisma predicates. `PATCH` compares and updates within a serializable transaction and retries bounded write conflicts. An account can still be deleted after the guard succeeds, so the database ownership and integrity rules remain in force for in-flight requests.

## Security limits

- URL validation checks format and rejects embedded credentials. It is insufficient protection against server-side request forgery (SSRF). Local and private test URLs may be stored, and CRUD performs no outbound HTTP or DNS requests.
- Before enabling the monitoring engine, enforce destination policy on resolved addresses at connection time and on every redirect. Address DNS rebinding, restrict network egress, and bound request duration and response size. Restrict monitoring to endpoints you own or have explicit authorization to monitor.
- Treat URLs as potentially sensitive because paths and query strings can contain secrets. Use test URLs without secret values. Monitor errors omit internal database, request, and stack details.
- Deleting a monitor permanently removes its check history and incidents through existing database cascades. Use `PATCH` with `{"isActive":false}` to disable it and retain the history.

## Local testing

From `backend`, use the project’s existing local PostgreSQL configuration with the initial migration already applied. The suite starts its own loopback Express server on an ephemeral port and uses two unique test accounts. It removes the test accounts and their fixture data on completion. Use a local database dedicated to development or tests.

```powershell
npx prisma validate
npm run build -- --noEmit
npm test
```

To verify JavaScript emission without modifying the repository’s tracked `dist` output, run the build with a temporary output path.

```powershell
$day04BuildDir = Join-Path ([System.IO.Path]::GetTempPath()) ('nextroapi-day04-build-' + [guid]::NewGuid().ToString('N'))
npm run build -- --outDir $day04BuildDir
```

For a manual Postman run, start the local backend with `npm run dev`. Register two disposable accounts and save their tokens in local Postman variables.

1. With the first account, create two test monitors and save one returned ID. Read it and compare the response with the create response.
2. Disable one monitor with `PATCH`, then list with `?page=1&limit=1&search=local&status=PENDING&isActive=false`. Check the results and pagination metadata.
3. Repeat the read, patch, and delete against the first account’s ID using the second account’s token. Expect `404` each time. Try an invalid UUID and an empty patch with the first token and expect `400`. Remove the token and expect `401`.
4. Delete the disposable monitor with the first token and confirm the empty `204` response and subsequent `404`.

## Completion checklist

- [x] Five authenticated CRUD routes with owner-scoped operations
- [x] Validated creation, partial updates, UUIDs, and list queries
- [x] Stable pagination, search, status filter, and explicit activity filter
- [x] Status reset on changes to check settings and documented cascade behavior
- [x] Local HTTP and PostgreSQL integration tests, including authentication and health smoke tests
- [x] API examples, architecture diagrams, and security limits documented
