# Backend Development Instructions

Apply the [root instructions](../AGENTS.md) and keep backend code compatible with TypeScript strict mode.

## Architecture

Follow the existing layered architecture:

Routes → Middleware → Controllers → Validators → Services → Prisma → PostgreSQL

## Responsibilities

- Routes define endpoints.
- Middleware handles authentication and shared request processing.
- Controllers manage HTTP requests and responses.
- Validators validate untrusted input.
- Services contain business logic and database operations.
- Utilities contain reusable helper functions.

## API Standards

- Use RESTful resource naming.
- Preserve existing API response conventions.
- Return appropriate HTTP status codes.
- Validate request bodies, route parameters and query parameters.
- Support bounded pagination for collection endpoints.
- Do not expose raw database errors or stack traces.

## Authentication and Authorization

- Reuse the existing JWT authentication middleware.
- Obtain user identity from verified authentication context.
- Never trust client-supplied ownership fields.
- Enforce resource ownership in database queries.
- Never return password hashes or secrets.
- Reject unauthorized access.
- Match the resource ID and verified owner ID in the database predicate for reads, writes, and deletes. Return the same `404` for a missing resource and one owned by another account.
- Use strict Zod schemas and allowlisted fields for writes. Keep IDs, ownership, derived status, and timestamps server-managed.

## Database Standards

- Reuse the existing Prisma Client.
- Preserve Prisma 6.19.0 compatibility.
- Use explicit field selection where appropriate.
- Use transactions when atomic operations are required.
- Review cascade deletion behavior.
- Do not reset the database.
- Request approval before schema changes or destructive migrations.

## Monitoring Security

- Monitor only authorized endpoints.
- Treat monitor URLs as untrusted input.
- Do not perform outbound requests from CRUD operations.
- Require SSRF safeguards before enabling the monitoring engine.
- Apply request timeouts, concurrency limits and response-size limits when the engine is implemented.

## Testing

Test successful operations, invalid input, missing authentication, resource ownership and failure scenarios.

## Verification

Run applicable commands:

- `npm run build`
- `npx prisma validate`
- `npx prisma migrate status` against the intended local database when relevant
- `npm test` against a migrated, isolated local PostgreSQL database

Run configured lint and test scripts when available.

Do not report unexecuted checks as successful.
