# Frontend Development Instructions

Apply the [root instructions](../AGENTS.md). The current UI displays API and database health. Dashboard and monitor screens are planned.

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
- Use a public Vite API base URL when implementing centralized API configuration. The current health probes use hardcoded loopback URLs.
- Handle loading, success, empty and error states.
- Handle expired authentication appropriately.
- Do not expose backend secrets.

## Authentication

- Follow the approved authentication architecture.
- Do not introduce persistent token storage without review.
- Never treat frontend route protection as a replacement for backend authorization.

## Testing

Verify forms, validation, API integration, responsive layouts and error handling.

## Verification

Run npm run build and available lint and test scripts.

Do not claim successful verification unless commands were executed.

The existing hook lint failures in `App.tsx` and `DatabaseStatus.tsx` are tracked in the [technical debt register](../docs/TECHNICAL_DEBT.md). Run lint and report its actual outcome.
