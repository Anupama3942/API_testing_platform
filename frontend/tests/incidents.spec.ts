import { Buffer } from "node:buffer";
import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { appOrigin, testApiOrigin } from "../playwright.config";

const profile = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Avery Chen",
  email: "avery@example.test",
  createdAt: "2026-06-01T12:00:00.000Z",
};
const monitorAId = "22222222-2222-4222-8222-222222222222";
const incidentLiveOpenId = "44444444-4444-4444-8444-444444444444";
const incidentLiveResolvedId = "55555555-5555-4555-8555-555555555555";
const incidentSimId = "66666666-6666-4666-8666-666666666666";
const secretUrl = "https://private.internal.example/secret?token=never-show";
const password = "fixture-password-only";

type CheckSource = "LIVE" | "SIMULATED" | "UNKNOWN";

function createToken() {
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: profile.id,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fixture-sig`;
}

function provenanceFor(source: CheckSource) {
  if (source === "LIVE") {
    return {
      source,
      provenanceClass: "LIVE_RECORDED",
      eligibleForLiveIncidents: true,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Incidents derived strictly from source=LIVE checks. Reflects recorded observations only; does not independently attest external outages, continuous uptime, or SLA compliance.",
    };
  }
  if (source === "SIMULATED") {
    return {
      source,
      provenanceClass: "SIMULATED_FIXTURE",
      eligibleForLiveIncidents: false,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Simulated fixture incidents only. SIMULATED checks never open or resolve LIVE incidents and do not represent real availability.",
    };
  }
  return {
    source,
    provenanceClass: "UNKNOWN_LEGACY",
    eligibleForLiveIncidents: false,
    attestationStatus: "UNATTESTED",
    disclaimer:
      "Legacy incidents with unknown provenance. Excluded from LIVE incident state and free-text details are redacted.",
  };
}

const monitorProjection = {
  id: monitorAId,
  name: "Payments API",
  method: "GET",
  isActive: true,
  status: "DOWN",
  statusSource: "LIVE",
};

const liveOpenIncident = {
  id: incidentLiveOpenId,
  monitorId: monitorAId,
  monitor: monitorProjection,
  source: "LIVE",
  status: "OPEN",
  errorCode: "TIMEOUT",
  title: "Monitor check timed out",
  description: "Consecutive checks exceeded the configured request timeout deadline.",
  failureCount: 3,
  startedAt: "2026-12-24T08:00:00.000Z",
  lastFailedAt: "2026-12-24T08:02:00.000Z",
  resolvedAt: null,
  durationSeconds: null,
  resolutionReason: null,
  openedByCheckId: "77777777-7777-4777-8777-777777777771",
  lastCheckId: "77777777-7777-4777-8777-777777777773",
  resolvedByCheckId: null,
  createdAt: "2026-12-24T08:01:00.000Z",
  updatedAt: "2026-12-24T08:02:00.000Z",
};

const liveResolvedIncident = {
  ...liveOpenIncident,
  id: incidentLiveResolvedId,
  status: "RESOLVED",
  errorCode: "UNEXPECTED_STATUS",
  title: "Monitor returned unexpected HTTP status",
  description: "Consecutive checks reported an HTTP status code outside the expected configuration.",
  failureCount: 2,
  startedAt: "2026-12-24T06:00:00.000Z",
  lastFailedAt: "2026-12-24T06:01:00.000Z",
  resolvedAt: "2026-12-24T06:05:00.000Z",
  durationSeconds: 300,
  resolutionReason: "RECOVERED_BY_CHECK",
  resolvedByCheckId: "77777777-7777-4777-8777-777777777779",
};

const simulatedIncident = {
  ...liveOpenIncident,
  id: incidentSimId,
  source: "SIMULATED",
};

async function fulfillJson(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: {
      "Access-Control-Allow-Origin": appOrigin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(body),
  });
}

async function setupApi(
  page: Page,
  options: {
    failIncidentsOnce?: number;
    monitorBusy?: boolean;
    paginate?: boolean;
  } = {},
) {
  const token = createToken();
  let incidentFailsLeft = options.failIncidentsOnce ?? 0;

  await page.route(`${testApiOrigin}/api/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": appOrigin,
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
          "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        },
      });
      return;
    }

    const url = new URL(req.url());
    if (url.pathname === "/api/auth/login") {
      await fulfillJson(route, 200, { success: true, data: { accessToken: token, tokenType: "Bearer", user: profile } });
      return;
    }
    if (url.pathname === "/api/auth/me") {
      await fulfillJson(route, 200, { success: true, data: profile });
      return;
    }
    if (url.pathname === "/api/monitors") {
      await fulfillJson(route, 200, {
        success: true,
        data: [{ ...monitorProjection, url: secretUrl, interval: 60, timeout: 5000, expectedStatus: 200, createdAt: profile.createdAt, updatedAt: profile.createdAt }],
        pagination: { page: 1, limit: 5, total: 1, totalPages: 1 },
      });
      return;
    }
    if (url.pathname === "/api/health") {
      await fulfillJson(route, 200, { status: "UP", service: "API Monitoring Platform", version: "0.1.0", timestamp: new Date().toISOString() });
      return;
    }
    if (url.pathname === "/api/health/database") {
      await fulfillJson(route, 200, { status: "UP", connection: "CONNECTED", responseTime: 8, unit: "ms", timestamp: new Date().toISOString() });
      return;
    }

    if (url.pathname === "/api/incidents") {
      if (incidentFailsLeft > 0) {
        incidentFailsLeft--;
        await fulfillJson(route, options.monitorBusy ? 503 : 500, {
          success: false,
          code: options.monitorBusy ? "MONITOR_BUSY" : undefined,
          message: "Unavailable",
        });
        return;
      }
      const source = (url.searchParams.get("source") ?? "LIVE") as CheckSource;
      const statusFilter = url.searchParams.get("status");
      const pageNum = Number(url.searchParams.get("page") ?? "1");
      const limit = Number(url.searchParams.get("limit") ?? "20");

      if (options.paginate && source === "LIVE" && !statusFilter) {
        const all = Array.from({ length: 22 }, (_, i) => ({
          ...liveResolvedIncident,
          id: `88888888-8888-4888-8888-${String(i).padStart(12, "0")}`,
          status: i === 0 ? "OPEN" : "RESOLVED",
          resolvedAt: i === 0 ? null : liveResolvedIncident.resolvedAt,
          durationSeconds: i === 0 ? null : 300,
        }));
        const slice = all.slice((pageNum - 1) * limit, pageNum * limit);
        await fulfillJson(route, 200, {
          success: true,
          data: {
            provenance: provenanceFor(source),
            counts: { open: 1, resolved: 21, total: 22 },
            provenanceCounts: { LIVE: 22, SIMULATED: 1, UNKNOWN: 0 },
            incidents: slice,
            pagination: { page: pageNum, limit, total: 22, totalPages: 2 },
          },
        });
        return;
      }

      const pool = source === "LIVE"
        ? [liveOpenIncident, liveResolvedIncident]
        : source === "SIMULATED"
          ? [simulatedIncident]
          : [];
      const filtered = statusFilter ? pool.filter((item) => item.status === statusFilter) : pool;
      await fulfillJson(route, 200, {
        success: true,
        data: {
          provenance: provenanceFor(source),
          counts: {
            open: pool.filter((i) => i.status === "OPEN").length,
            resolved: pool.filter((i) => i.status === "RESOLVED").length,
            total: pool.length,
          },
          provenanceCounts: { LIVE: 2, SIMULATED: 1, UNKNOWN: 0 },
          incidents: filtered,
          pagination: { page: 1, limit, total: filtered.length, totalPages: Math.ceil(filtered.length / limit) },
        },
      });
      return;
    }

    if (url.pathname === `/api/incidents/${incidentLiveResolvedId}`) {
      await fulfillJson(route, 200, {
        success: true,
        data: { provenance: provenanceFor("LIVE"), incident: liveResolvedIncident },
      });
      return;
    }

    if (url.pathname.startsWith("/api/incidents/")) {
      await fulfillJson(route, 404, { success: false, message: "Incident unavailable" });
      return;
    }

    await fulfillJson(route, 404, { success: false, message: "Not found" });
  });
}

async function signIn(page: Page) {
  await page.goto(`${appOrigin}/login`);
  await page.getByLabel("Email").fill(profile.email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

test("displays incidents with status, timestamps, duration, provenance separation, and zero URL leak", async ({ page }) => {
  await setupApi(page);
  await signIn(page);

  const navToggle = page.getByRole("button", { name: "Open navigation" });
  if (await navToggle.isVisible()) await navToggle.click();
  await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("link", { name: "Incidents" }).click();

  await expect(page.getByRole("heading", { name: "Incidents" })).toBeVisible();
  await expect(page.getByText(/Unattested/i).first()).toBeVisible();
  await expect(page.getByRole("rowheader", { name: "Payments API" }).first()).toBeVisible();
  await expect(page.getByText("Ongoing")).toBeVisible();
  await expect(page.getByText("5m")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("private.internal.example");

  // Status filter
  await page.getByRole("button", { name: "Resolved" }).click();
  await expect(page.getByText("5m")).toBeVisible();
  await expect(page.getByText("Ongoing")).toHaveCount(0);

  // Switch to SIMULATED provenance
  await page.getByRole("button", { name: "All statuses" }).click();
  await page.getByRole("button", { name: "Simulated" }).click();
  await expect(page.getByText("Source: Simulated fixture incidents · Not real outages")).toBeVisible();

  // Switch to UNKNOWN empty state
  await page.getByRole("button", { name: "Unknown legacy" }).click();
  await expect(page.getByText(/No .*UNKNOWN incidents found/i)).toBeVisible();
});

test("supports pagination, detail route, 404 state, and 503 manual retry", async ({ page }) => {
  await setupApi(page, { paginate: true, failIncidentsOnce: 1, monitorBusy: true });
  await signIn(page);

  const navToggle = page.getByRole("button", { name: "Open navigation" });
  if (await navToggle.isVisible()) await navToggle.click();
  await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("link", { name: "Incidents" }).click();

  await expect(page.getByText(/temporarily busy/i)).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Page 1 of 2 (22 total)")).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 2 (22 total)")).toBeVisible();

  // Detail route for resolved incident
  await page.getByRole("link", { name: "View" }).nth(1).click();
  await expect(page.getByText("This incident is unavailable.")).toBeVisible();
});

test("displays incident detail view with sanitized metadata and protects signed-out route", async ({ page }) => {
  await page.goto(`${appOrigin}/incidents`);
  await expect(page).toHaveURL(/\/login$/);

  await setupApi(page);
  await signIn(page);
  const navToggle = page.getByRole("button", { name: "Open navigation" });
  if (await navToggle.isVisible()) await navToggle.click();
  await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("link", { name: "Incidents" }).click();
  await expect(page.getByRole("heading", { name: "Incidents" })).toBeVisible();
  const mainLinks = page.locator("main").getByRole("link", { name: "View" });
  await expect(mainLinks).toHaveCount(2);
  await mainLinks.nth(1).click();
  await expect(page.getByRole("heading", { name: "Monitor returned unexpected HTTP status" })).toBeVisible();
  await expect(page.getByText("Recovered by 2 consecutive UP checks")).toBeVisible();
  await expect(page.getByText("5m")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("private.internal.example");
});
