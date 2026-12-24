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
| `GET /api/monitors/:id/checks` | Bearer | `200` returns paginated check history in `data`, `meta` (`monitor`, `window`, `provenance`), and `pagination`. Defaults to `range=24h`, `source=LIVE`, `page=1`, `limit=20` (`maxPage=500`, `maxLimit=100`, `maxOffset=10000`). Supports optional `status=UP\|DOWN`. Ordered `checkedAt DESC, id DESC`. |
| `GET /api/monitors/:id/analytics` | Bearer | `200` returns single-monitor `monitor`, `window`, `provenance`, `basis`, `hasData`, `summary`, raw `provenanceCounts`, and fixed-width `series` (`24` × `1h`, `28` × `6h`, `30` × `1d`). Defaults to `range=24h`, `source=LIVE`. |
| `GET /api/analytics/overview` | Bearer | `200` returns tenant-scoped `window`, `provenance`, `basis`, `hasData`, `monitorCounts`, check-weighted `summary`, raw `provenanceCounts`, `series`, paginated `monitors` (`createdAt DESC, id DESC`), and `pagination`. Defaults to `range=24h`, `source=LIVE`, `page=1`, `limit=10` (`maxPage=101`, `maxLimit=50`, `maxOffset=1000`). |
| `GET /api/incidents` | Bearer | `200` returns source-scoped `provenance`, counts, per-source counts, incidents, and pagination. Defaults to `source=LIVE`, `page=1`, `limit=20`; accepts `source=LIVE\|SIMULATED\|UNKNOWN`, optional `status=OPEN\|RESOLVED` and owned `monitorId`; maximum page `500`, limit `100`, offset `10000`. |
| `GET /api/incidents/:id` | Bearer | `200` returns one owned incident and provenance. Missing and non-owned IDs return the same `404`. |

Auth and Monitor Management use a `success` envelope with `message` and `data` where applicable. Invalid monitor body, path, or list input returns `400`. Missing or invalid authentication returns `401`. A verified token whose account is absent receives `401 User account unavailable` on any protected route. An account lookup failure returns a generic `500 Internal server error`. Missing and non-owned monitor IDs return the same `404`. Consult the [Day 04 guide](day-04-monitor-management.md) for writable fields, validation limits, filters, and examples.

Monitor creates, updates, and deletes may return a `503` with `code: "MONITOR_BUSY"` and `Retry-After` when the write has not started. Clients may preserve the draft and let the user retry. A `503` with `code: "MONITOR_WRITE_UNCONFIRMED"` means the write may have committed. Reload server data before retrying. A conflicting read may return `503` until the original transaction has ended and the server has reconciled its state. Neither response authorizes an automatic replay.

Monitor list, detail, create, and update include read-only `statusSource` with `UNKNOWN`, `SIMULATED`, or `LIVE`. Status filters still use `UP`, `DOWN`, and `PENDING`. The UI treats missing or unrecognized source values as `UNKNOWN` and shows `PENDING` as **Not checked**. Create and update reject client-supplied `source` and `statusSource`. The delete response remains empty.

The `/api/auth`, `/api/monitors`, and `/api/analytics` scopes send `Cache-Control: no-store`, including token responses, validation and rate-limit errors, `404` / `503` responses, and monitor deletion's empty `204`. Public health behavior is unchanged.

Analytics, check-history, and incident endpoints default `source` to `LIVE`, reject mixed values such as `ALL`, duplicate-parameter arrays, nested keys, unknown fields, and unbounded pagination offsets with `400`. Incident transitions use two consecutive DOWN checks to open and two consecutive UP checks to resolve, separately per source; `UNKNOWN` checks do not transition incidents. Incident responses redact monitor URLs and replace free text from `UNKNOWN` legacy incidents with fixed safe text. Provenance is explicitly `UNATTESTED`; a recorded LIVE incident is not an outage or SLA attestation. The `/api/incidents` scope sends `Cache-Control: no-store` on success and errors. Deployable LIVE monitoring remains disabled under the approved release gate.

## Incident management

Incident management is read-only. Clients cannot create, update, or resolve incidents directly; transitions are derived inside the check persistence transaction. Email notifications remain planned.
