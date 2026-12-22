# Frontend Development Instructions

Apply the [root instructions](../AGENTS.md). The current UI provides authentication and a read-only dashboard. Monitor editing screens are planned.

## Technology

- React
- TypeScript
- Vite

Inspect existing dependencies before introducing UI frameworks or state management libraries.

## Architecture

Organize code into reusable components, pages, hooks, services, types and utilities when required.

## UI Standards

- Maintain a consistent visual design.
- Support desktop and mobile layouts.
- Use accessible colors and readable typography.
- Provide visible keyboard focus states.
- Use semantic HTML.
- Provide accessible labels for form controls.

## Component Standards

- Prefer reusable components.
- Use meaningful names.
- Keep components focused.
- Avoid unnecessary global state.
- Avoid unnecessary dependencies.
- Keep new components and API models type-safe under the existing TypeScript project configurations.

## API Integration

- Centralize API communication.
- Use typed request and response models.
- Use the centralized API client and the configured public `VITE_API_BASE_URL` origin for all API calls.
- Handle loading, success, empty and error states.
- Handle expired authentication appropriately.
- Do not expose backend secrets.

## Authentication

- Follow the approved authentication architecture.
- Keep access tokens in memory. Preserve session cancellation and stale-response protection.
- Never treat frontend route protection as a replacement for backend authorization.

## Testing

Verify forms, validation, API integration, responsive layouts and error handling.

## Verification

Run npm run build and available lint and test scripts.

Do not claim successful verification unless commands were executed.

Keep lint blocking in CI and report its actual outcome.
