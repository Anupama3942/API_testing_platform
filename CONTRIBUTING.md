# Contributing

Read the applicable `AGENTS.md` files, the [roadmap](docs/DEVELOPMENT_ROADMAP.md), and the relevant API or architecture reference. Use a descriptive branch such as `feature/monitor-management` and keep unrelated changes out of the diff.

```mermaid
flowchart LR
    Inspect["Inspect source and status"] --> Scope["Confirm scope and approval gates"]
    Scope --> Edit["Make focused changes"]
    Edit --> Check["Run applicable local checks"]
    Check --> Review["Review diff and update docs"]
    Review --> PR["Open a PR after approval"]
    PR --> CI["Read hosted CI results"]
```

Use lockfile installs, the [setup guide](README.md#local-setup), and a dedicated local test database for integration checks. Run the configured build, validation, lint, and test commands. Record exact failures and tests you could not run. Distinguish local results from GitHub Actions results.

Use descriptive Conventional Commit messages when the owner approves a commit. A PR should explain the user-visible change, how the reviewer can verify it, and any security, migration, or documentation impact. Obtain approval for schema changes, destructive database work, major upgrades, changes to authentication architecture, licensing, deployment, and pushing or committing. Review the [technical debt register](docs/TECHNICAL_DEBT.md) before taking on cleanup.
