# Day 06 — Monitor Management UI

Sign in and open **Monitors** from the workspace navigation. Use **New monitor** or a row’s **Actions** disclosure to create or edit a configuration, enable or disable it, and permanently delete it. The form uses the [Day 04 contract](day-04-monitor-management.md#validation) and asks users to configure endpoints they own or have explicit permission to monitor.

The list debounces name search by 300 ms, sends the selected stored status and activity, and pages through 10 owned records at a time. The table displays stored status and activity separately. After a confirmed write, the list reloads with the active filters. An out-of-range page moves back to the last valid page. The overview loads a fresh unfiltered count and five recent configurations on return.

## Use cases

```mermaid
flowchart LR
    Owner[Signed-in account] --> List[Search, filter, and page through monitors]
    Owner --> Create[Create configuration]
    Owner --> Edit[Read and edit configuration]
    Owner --> Toggle[Enable or disable]
    Owner --> Delete[Confirm permanent deletion]
    Owner --> Overview[View refreshed count and recent monitors]
    List & Create & Edit & Toggle & Delete --> API[Owner-scoped Monitor API]
```

## Create sequence

```mermaid
sequenceDiagram
    actor Owner
    participant Form as Monitor form
    participant Client as Session and typed API client
    participant API as Express Monitor API
    participant DB as PostgreSQL
    Owner->>Form: Submit configuration
    Form->>Form: Validate fields and acquire write guard
    Form->>Client: Send allowlisted configuration
    Client->>API: POST /api/monitors
    API->>DB: Verify account and store owned configuration
    alt Created
        API-->>Client: 201 and saved monitor
        Client-->>Form: Confirm creation
        Form->>Client: Reload active query
    else Invalid configuration
        API-->>Form: 400 field feedback through client
    else Authentication unavailable
        API-->>Client: 401
        Client-->>Form: End session and discard protected state
    else Outcome unknown
        Form-->>Owner: Check server data before retrying
    end
```

## Monitor management activity

```mermaid
flowchart TD
    Start[Open Monitors] --> Guard{Current session?}
    Guard -->|No| Login[Sign in]
    Guard -->|Yes| List[Load current owned query]
    List --> Filters[Search, filter, or page]
    Filters --> List
    List --> Action[Create, edit, toggle, or delete]
    Action --> Validate{Valid and confirmed?}
    Validate -->|No| Input[Keep draft and explain the issue]
    Validate -->|Yes| Write[Send one write]
    Write --> Result{Result}
    Result -->|Confirmed| Refresh[Refresh query and correct pagination]
    Refresh --> List
    Result -->|Unauthorized| Login
    Result -->|Outcome unknown| Reconcile[Check current server data before retry]
```

## Data and security

- Deleting a monitor permanently removes its associated checks and incidents. Disabling it keeps those records. Configuring an endpoint stores its URL without contacting it.
- The API origin is fixed and item paths require UUIDs. Tokens stay in memory. Logout, expiry, and a protected `401` end the current session. Leaving the route cancels its requests. Old results cannot change the current session or its visible data.
- A timeout, lost response, or unexpected write response can leave the outcome unknown. The UI blocks another write until a server check. Creation reconciliation looks up matching names and lets the user review existing records. Names are not unique, so this check cannot prove that a particular request was committed. Resubmission is always deliberate.

## Verification

Run the frontend clean install, lint, build, test type-check, browser suite, and audits as described in the [testing strategy](TESTING_STRATEGY.md). Validate the production bundle and responsive views at 320, 390, 768, 960, 1280, and 1440 px. The browser fixtures use synthetic credentials and destinations, with traces, video, and automatic screenshots disabled.

For live acceptance, use a fresh loopback PostgreSQL database with the checked-in migration and a separate backend instance. Point a production frontend build at that instance through the permitted frontend origin or a disposable same-origin proxy. Use two synthetic accounts. Exercise CRUD, filters, pagination after deletion, overview refresh, and Back after logout. Verify that account B receives the same `404` when reading, editing, or deleting account A's monitor. Run the backend integration suite for cascade and authorization checks.

The clean frontend install, lint, production build, and strict browser-test type-check passed. The 42 browser checks passed on Windows Chrome and on Debian 12 with Node.js 22.24.0 and Chromium Headless Shell 161.0.8219.4. Full and production-only dependency audits reported zero findings for both packages. The existing migration and all 19 backend tests passed on disposable PostgreSQL.

The live two-account browser run passed against Express and a fresh disposable database through a loopback proxy. It confirmed CRUD, page correction, dashboard refresh, owner isolation, and Back after logout. The production build showed no development-tools overlay. Hosted CI remains pending for this change.
