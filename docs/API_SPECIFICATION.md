# API specification

The local base URL is `http://127.0.0.1:5000`. Send JSON with `Content-Type: application/json` for write requests. Protected endpoints expect `Authorization: Bearer <access-token>`. The token placeholder represents a value from login.

## Implemented endpoints

| Method and path | Auth | Current contract |
| --- | --- | --- |
| `GET /` | Public | `200` with a welcome `message`. |
| `GET /api/health` | Public | `200` with `status`, `service`, `version`, and `timestamp`. |
| `GET /api/health/database` | Public | `200` with PostgreSQL connection status, measured `responseTime`, `unit`, and timestamp. `503` reports database unavailability. |
| `POST /api/auth/register` | Public, rate limited | Accepts `name`, `email`, `password`. `201` returns the public user. `400` rejects invalid input, `409` handles duplicate registration, and `429` applies the rate limit. |
| `POST /api/auth/login` | Public, rate limited | Accepts `email` and `password`. `200` returns `data.accessToken`, `data.tokenType`, and `data.user`. Errors include `400`, `401`, and `429`. |
| `GET /api/auth/me` | Bearer | `200` with the caller's public profile. `401` for invalid authentication or an unavailable account. |
| `POST /api/monitors` | Bearer | `201` creates a monitor for the caller, initially `PENDING`. |
| `GET /api/monitors` | Bearer | `200` returns filtered records in `data` and `page`, `limit`, `total`, and `totalPages` in `pagination`. |
| `GET /api/monitors/:id` | Bearer | `200` returns an owned monitor. |
| `PATCH /api/monitors/:id` | Bearer | `200` returns the updated owned monitor. A changed URL, method, timeout, or expected status resets status to `PENDING`. |
| `DELETE /api/monitors/:id` | Bearer | `204` with an empty body after deleting the owned monitor and its dependent history and incidents. |

Auth and Monitor Management use a `success` envelope with `message` and `data` where applicable. Invalid monitor body, path, or list input returns `400`. Missing or invalid authentication returns `401`. A verified token whose account is absent receives `401 User account unavailable` on any protected route. An account lookup failure returns a generic `500 Internal server error`. Missing and non-owned monitor IDs return the same `404`. Consult the [Day 04 guide](day-04-monitor-management.md) for writable fields, validation limits, filters, and examples.

The `/api/auth` and `/api/monitors` scopes send `Cache-Control: no-store`, including token responses, validation and rate-limit errors, and monitor deletion's empty `204`. Public health behavior is unchanged.

## Planned API surface

The roadmap calls for check history, uptime and response-time metrics, incident retrieval and lifecycle management, and notification settings. Exact paths and payloads remain to be designed alongside their authorization and pagination policies.
