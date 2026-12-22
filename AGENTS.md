# AGENTS.md

## 1. Project Identity

- Project: API Monitoring Platform
- Repository: API_testing_platform
- Ownership: Personal project
- Current phase: University-level MVP
- Future direction: Industry-ready SaaS platform

## 2. Project Objective

Build a secure, maintainable API monitoring platform that allows authenticated users to configure authorized API endpoints, monitor availability, analyze response times, manage incidents and receive notifications.

The current baseline includes the health UI and APIs, Prisma/PostgreSQL, account authentication, and Day 04 Monitor CRUD. Use the [roadmap](docs/DEVELOPMENT_ROADMAP.md) for planned work and the [testing strategy](docs/TESTING_STRATEGY.md) for verification. Record implementation and test results independently.

## 3. Technology Stack

### Frontend

- React
- TypeScript
- Vite

### Backend

- Node.js
- Express
- TypeScript
- PostgreSQL
- Prisma ORM 6.19.0
- Zod
- JWT
- bcryptjs

### Development

- Git and GitHub
- Windows PowerShell
- Postman
- Codex

Inspect existing dependencies before introducing new technologies.

## 4. Required Development Workflow

For every task:

1. Read applicable AGENTS.md files.
2. Inspect relevant documentation.
3. Inspect existing source code and Git status.
4. Identify requirements and dependencies.
5. Produce an implementation plan.
6. Identify blockers and security concerns.
7. Implement only the requested scope.
8. Run relevant build, lint and test commands.
9. Review the resulting Git diff.
10. Update relevant documentation.
11. Report actual results and remaining limitations.

## 5. General Engineering Rules

- Preserve existing working functionality.
- Use TypeScript strict-mode-compatible code.
- Follow separation of concerns.
- Prefer simple, maintainable solutions.
- Avoid unnecessary abstractions and dependencies.
- Do not introduce breaking changes without approval.
- Do not silently change project requirements.
- Do not modify unrelated files.
- Reuse existing utilities and components.
- Do not introduce company branding.

## 6. Security Rules

- Never expose credentials, JWT secrets or access tokens.
- Never commit real environment files.
- Validate all untrusted inputs.
- Enforce authentication and resource ownership.
- Prevent unauthorized resource access.
- Use parameterized database operations.
- Do not expose internal errors to clients.
- Monitor only owned or explicitly authorized API endpoints.
- Do not enable outbound monitoring until appropriate destination security safeguards are implemented.

## 7. Approval Requirements

Request approval before:

- Destructive database operations
- Database schema changes
- Major dependency upgrades
- Authentication architecture changes
- Production deployment
- Deleting important project files
- Introducing paid external services
- Committing or pushing changes

## 8. Git Rules

- Use descriptive feature branches.
- Keep changes focused.
- Follow Conventional Commits.
- Review staged changes before committing.
- Never force-push without explicit approval.
- Never overwrite unrelated user changes.
- Keep generated output, dependency installs, and real environment files out of new changes. The existing tracked backend dependencies are scheduled for separate cleanup.
- Obtain the owner's approval before selecting a repository license.

## 9. Testing Rules

- Run available non-destructive tests.
- Use isolated local test data.
- Do not access unauthorized external systems.
- Never claim tests passed unless executed.
- Clearly report tests that could not be executed.

## 10. Documentation Rules

Update relevant files under docs/ when architecture, requirements, API contracts or security behavior changes.

Use Mermaid diagrams where appropriate.

Use the [README](README.md) for setup, [CONTRIBUTING](CONTRIBUTING.md) for review workflow, and [SECURITY](SECURITY.md) for private reporting. Preserve existing ADRs and link to the relevant contract or design instead of repeating it.

## 11. Definition of Done

A task is complete when:

- Acceptance criteria are satisfied.
- Relevant builds and tests pass.
- Security requirements are satisfied.
- Documentation is updated.
- No secrets are exposed.
- Remaining limitations are documented.
- Changes are ready for developer review.

## 12. Final Task Report

Every implementation report must include:

- Summary
- Files created
- Files modified
- Design decisions
- Commands executed
- Actual test results
- Security considerations
- Blockers
- Remaining limitations
- Recommended next steps

