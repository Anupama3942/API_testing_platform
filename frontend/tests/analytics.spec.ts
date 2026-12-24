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
const monitorBId = "33333333-3333-4333-8333-333333333333";
const secretUrl = "https://private.internal.example/secret?token=never-show";
const password = "fixture-password-only";
const baseTime = Date.parse("2026-12-24T06:00:00.000Z");

type AnalyticsRange = "24h" | "7d" | "30d";
type CheckSource = "LIVE" | "SIMULATED" | "UNKNOWN";

function provenanceFor(source: CheckSource) {
  if (source === "LIVE") {
    return {
      source,
      provenanceClass: "LIVE_RECORDED",
      eligibleForLiveAnalytics: true,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Filtered strictly to rows recorded with source=LIVE. Reflects stored check observations only; source=LIVE alone does not independently attest external availability, continuous uptime, or an SLA.",
    };
  }
  if (source === "SIMULATED") {
    return {
      source,
      provenanceClass: "SIMULATED_FIXTURE",
      eligibleForLiveAnalytics: false,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Filtered strictly to controlled simulated fixture checks. Does not represent real outbound requests or endpoint availability.",
    };
  }
  return {
    source,
    provenanceClass: "UNKNOWN_LEGACY",
    eligibleForLiveAnalytics: false,
    attestationStatus: "UNATTESTED",
    disclaimer:
      "Filtered strictly to checks with unknown provenance. Origin cannot be established; excluded from live analytics.",
  };
}

function windowFor(range: AnalyticsRange) {
  const def = range === "24h"
    ? { durationMs: 24 * 3_600_000, bucketSize: "1h", bucketSeconds: 3_600, bucketCount: 24 }
    : range === "7d"
      ? { durationMs: 7 * 86_400_000, bucketSize: "6h", bucketSeconds: 21_600, bucketCount: 28 }
      : { durationMs: 30 * 86_400_000, bucketSize: "1d", bucketSeconds: 86_400, bucketCount: 30 };
  return {
    range,
    start: new Date(baseTime - def.durationMs).toISOString(),
    end: new Date(baseTime).toISOString(),
    boundary: "HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE",
    bucketSize: def.bucketSize,
    bucketSeconds: def.bucketSeconds,
    bucketCount: def.bucketCount,
  };
}

const basis = {
  successRateBasis: "OBSERVED_CHECKS_ONLY",
  latencyPolicy: "MEASURED_RESPONSES_INCLUDING_HTTP_DOWN",
  smallSampleThreshold: 20,
  includesHistoryAcrossConfigResets: true,
};

function makeSeries(range: AnalyticsRange, source: CheckSource, empty = false) {
  const win = windowFor(range);
  const startMs = Date.parse(win.start);
  return Array.from({ length: win.bucketCount }, (_, index) => {
    const bucketStart = new Date(startMs + index * win.bucketSeconds * 1000).toISOString();
    // Deliberately include null-latency gaps (indices 2..4 and timeout-only index 6) and an isolated point at index 5.
    if (empty || (index >= 2 && index <= 4) || index > 8) {
      return {
        bucketStart,
        totalChecks: 0,
        upChecks: 0,
        downChecks: 0,
        observedSuccessRate: null,
        avgResponseTimeMs: null,
        p95ResponseTimeMs: null,
        latencySampleCount: 0,
      };
    }
    if (index === 6) {
      return {
        bucketStart,
        totalChecks: 2,
        upChecks: 0,
        downChecks: 2,
        observedSuccessRate: 0,
        avgResponseTimeMs: null,
        p95ResponseTimeMs: null,
        latencySampleCount: 0,
      };
    }
    const baseMs = source === "SIMULATED" ? 18 : 65;
    return {
      bucketStart,
      totalChecks: 4,
      upChecks: index === 1 ? 3 : 4,
      downChecks: index === 1 ? 1 : 0,
      observedSuccessRate: index === 1 ? 75 : 100,
      avgResponseTimeMs: baseMs + index * 10,
      p95ResponseTimeMs: baseMs + index * 18 + 20,
      latencySampleCount: 4,
    };
  });
}

function makeOverview(
  range: AnalyticsRange,
  source: CheckSource,
  options: { emptyAccount?: boolean; simOnly?: boolean } = {},
) {
  const empty = Boolean(options.emptyAccount || (options.simOnly && source === "LIVE"));
  const totalChecks = empty ? 0 : source === "SIMULATED" ? 12 : source === "UNKNOWN" ? 3 : 20;
  const upChecks = empty ? 0 : source === "SIMULATED" ? 11 : source === "UNKNOWN" ? 2 : 18;
  const downChecks = totalChecks - upChecks;
  const sampleCount = empty ? 0 : totalChecks - 1;
  return {
    success: true,
    data: {
      window: windowFor(range),
      provenance: provenanceFor(source),
      basis,
      hasData: totalChecks > 0,
      monitorCounts: options.emptyAccount
        ? { total: 0, active: 0, disabled: 0 }
        : { total: 2, active: 1, disabled: 1 },
      summary: {
        totalChecks,
        upChecks,
        downChecks,
        observedSuccessRate: totalChecks === 0 ? null : Number(((upChecks / totalChecks) * 100).toFixed(2)),
        latency: {
          sampleCount,
          excludedCount: totalChecks - sampleCount,
          isLowSample: sampleCount > 0 && sampleCount < 20,
          avgMs: sampleCount === 0 ? null : source === "SIMULATED" ? 22.5 : 88.4,
          minMs: sampleCount === 0 ? null : 15,
          maxMs: sampleCount === 0 ? null : 190,
          p50Ms: sampleCount === 0 ? null : 75,
          p95Ms: sampleCount === 0 ? null : 165.5,
          p99Ms: sampleCount === 0 ? null : 188.2,
        },
      },
      provenanceCounts: options.emptyAccount
        ? { LIVE: 0, SIMULATED: 0, UNKNOWN: 0 }
        : options.simOnly
          ? { LIVE: 0, SIMULATED: 12, UNKNOWN: 3 }
          : { LIVE: 20, SIMULATED: 12, UNKNOWN: 3 },
      series: makeSeries(range, source, empty),
      monitors: options.emptyAccount ? [] : [
        {
          id: monitorAId,
          name: "Payments API",
          url: secretUrl, // Stray field to confirm client discards destination URLs.
          method: "GET",
          isActive: true,
          status: "PENDING",
          statusSource: "UNKNOWN",
          totalChecks,
          upChecks,
          downChecks,
          observedSuccessRate: totalChecks === 0 ? null : Number(((upChecks / totalChecks) * 100).toFixed(2)),
          avgResponseTimeMs: sampleCount === 0 ? null : source === "SIMULATED" ? 22.5 : 88.4,
          p95ResponseTimeMs: sampleCount === 0 ? null : 165.5,
          provenanceCounts: options.simOnly
            ? { LIVE: 0, SIMULATED: 12, UNKNOWN: 3 }
            : { LIVE: 20, SIMULATED: 12, UNKNOWN: 3 },
        },
        {
          id: monitorBId,
          name: "Catalog API",
          method: "HEAD",
          isActive: false,
          status: "UP",
          statusSource: "SIMULATED",
          totalChecks: 0,
          upChecks: 0,
          downChecks: 0,
          observedSuccessRate: null,
          avgResponseTimeMs: null,
          p95ResponseTimeMs: null,
          provenanceCounts: { LIVE: 0, SIMULATED: 0, UNKNOWN: 0 },
        },
      ],
      pagination: { page: 1, limit: 10, total: options.emptyAccount ? 0 : 2, totalPages: options.emptyAccount ? 0 : 1 },
    },
  };
}

function makeMonitorAnalytics(range: AnalyticsRange, source: CheckSource) {
  const win = windowFor(range);
  return {
    success: true,
    data: {
      monitor: {
        id: monitorAId,
        name: "Payments API",
        url: secretUrl,
        method: "GET",
        isActive: true,
        status: "PENDING",
        statusSource: "UNKNOWN",
      },
      window: win,
      provenance: provenanceFor(source),
      basis,
      hasData: true,
      summary: {
        totalChecks: 20,
        upChecks: 17,
        downChecks: 3,
        observedSuccessRate: 85,
        latency: {
          sampleCount: 18,
          excludedCount: 2,
          isLowSample: true,
          avgMs: 92.5,
          minMs: 24,
          maxMs: 210,
          p50Ms: 85,
          p95Ms: 180.5,
          p99Ms: 206.4,
        },
      },
      provenanceCounts: { LIVE: 20, SIMULATED: 12, UNKNOWN: 3 },
      series: makeSeries(range, source),
    },
  };
}

function makeChecks(range: AnalyticsRange, source: CheckSource, status: string | null, page: number) {
  const win = windowFor(range);
  const baseRows = [
    {
      id: "44444444-4444-4444-8444-444444444401",
      monitorId: monitorAId,
      status: "UP",
      source,
      statusCode: 200,
      responseTime: 78,
      errorCode: null,
      checkedAt: new Date(baseTime - 60_000).toISOString(),
    },
    {
      id: "44444444-4444-4444-8444-444444444402",
      monitorId: monitorAId,
      status: "DOWN",
      source,
      statusCode: null,
      responseTime: null,
      errorCode: "TIMEOUT",
      checkedAt: new Date(baseTime - 120_000).toISOString(),
    },
    {
      id: "44444444-4444-4444-8444-444444444403",
      monitorId: monitorAId,
      status: "DOWN",
      source,
      statusCode: 503,
      responseTime: 195,
      errorCode: source === "UNKNOWN" ? "LEGACY_ERROR" : "UNEXPECTED_STATUS",
      checkedAt: new Date(baseTime - 180_000).toISOString(),
    },
  ];
  const dataset = status
    ? baseRows.filter((r) => r.status === status)
    : Array.from({ length: 25 }, (_, i) => {
        const template = baseRows[i % baseRows.length];
        return {
          ...template,
          id: `44444444-4444-4444-8444-${String(i + 1).padStart(12, "0")}`,
          checkedAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
        };
      });
  const limit = 20;
  const total = dataset.length;
  const totalPages = Math.ceil(total / limit);
  const rows = dataset.slice((page - 1) * limit, page * limit);
  return {
    success: true,
    data: rows,
    meta: {
      monitor: {
        id: monitorAId,
        name: "Payments API",
        url: secretUrl,
        method: "GET",
        isActive: true,
        status: "PENDING",
        statusSource: "UNKNOWN",
      },
      window: { range, start: win.start, end: win.end, boundary: win.boundary },
      provenance: provenanceFor(source),
    },
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

type SeenRequest = { path: string; search: URLSearchParams; hasAuth: boolean };

async function mockApi(
  page: Page,
  options: {
    simOnly?: boolean;
    emptyAccount?: boolean;
    intercept?: (req: SeenRequest, reply: (status: number, body: unknown) => Promise<void>) => Promise<boolean>;
  } = {},
) {
  const seen: SeenRequest[] = [];
  const exp = Math.floor(Date.now() / 1000) + 600;
  const bearer = `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  const headers = {
    "access-control-allow-origin": appOrigin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
  };

  await page.route(`${testApiOrigin}/api/**`, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }

    const auth = request.headers().authorization;
    const isProtected =
      url.pathname === "/api/auth/me" ||
      url.pathname.startsWith("/api/monitors") ||
      url.pathname.startsWith("/api/analytics") ||
      url.pathname.startsWith("/api/notifications");
    expect(isProtected ? auth === `Bearer ${bearer}` : auth === undefined).toBe(true);

    const seenReq = { path: url.pathname, search: url.searchParams, hasAuth: Boolean(auth) };
    seen.push(seenReq);
    const reply = (status: number, json: unknown) => route.fulfill({ status, headers, json });
    if (await options.intercept?.(seenReq, reply)) return;

    if (url.pathname === "/api/auth/login") {
      return reply(200, { success: true, data: { accessToken: bearer, tokenType: "Bearer", user: profile } });
    }
    if (url.pathname === "/api/auth/me") return reply(200, { success: true, data: profile });
    if (url.pathname === "/api/health") {
      return reply(200, { status: "UP", service: "API", version: "0.1.0", timestamp: new Date(baseTime).toISOString() });
    }
    if (url.pathname === "/api/health/database") {
      return reply(200, { status: "UP", connection: "CONNECTED", responseTime: 8, unit: "ms", timestamp: new Date(baseTime).toISOString() });
    }
    if (url.pathname === "/api/monitors") {
      return reply(200, {
        success: true,
        data: options.emptyAccount ? [] : [
          { id: monitorAId, name: "Payments API", method: "GET", status: "PENDING", statusSource: "UNKNOWN", isActive: true },
        ],
        pagination: { page: 1, limit: 10, total: options.emptyAccount ? 0 : 1, totalPages: options.emptyAccount ? 0 : 1 },
      });
    }
    if (url.pathname === "/api/analytics/overview") {
      const range = (url.searchParams.get("range") ?? "24h") as AnalyticsRange;
      const source = (url.searchParams.get("source") ?? "LIVE") as CheckSource;
      return reply(200, makeOverview(range, source, options));
    }
    if (url.pathname === `/api/monitors/${monitorAId}/analytics`) {
      const range = (url.searchParams.get("range") ?? "24h") as AnalyticsRange;
      const source = (url.searchParams.get("source") ?? "LIVE") as CheckSource;
      return reply(200, makeMonitorAnalytics(range, source));
    }
    if (url.pathname === `/api/monitors/${monitorAId}/checks`) {
      const range = (url.searchParams.get("range") ?? "24h") as AnalyticsRange;
      const source = (url.searchParams.get("source") ?? "LIVE") as CheckSource;
      const status = url.searchParams.get("status");
      const pageNum = Number(url.searchParams.get("page") ?? "1");
      return reply(200, makeChecks(range, source, status, pageNum));
    }
    if (url.pathname.startsWith("/api/monitors/")) {
      return reply(404, { success: false, message: "Monitor unavailable" });
    }
    return reply(404, { success: false, message: "Unknown route" });
  });

  return seen;
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email address", { exact: true }).fill(profile.email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(`${appOrigin}/dashboard`);
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
}

async function openNavLink(page: Page, name: "Analytics" | "Monitors" | "Overview") {
  const menu = page.getByRole("button", { name: "Open navigation" });
  const nav = page.getByRole("navigation", { name: "Dashboard sections" });
  if (await menu.isVisible()) await menu.click();
  await expect(nav).toBeVisible();
  await nav.getByRole("link", { name, exact: true }).click();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

test("protects analytics routes when signed out", async ({ page }) => {
  await mockApi(page);
  await page.goto("/analytics");
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await page.goto(`/monitors/${monitorAId}/analytics`);
  await expect(page).toHaveURL(`${appOrigin}/login`);
});

test("enforces honest provenance separation, neutral non-LIVE styling, and no URL exposure", async ({ page }) => {
  const seen = await mockApi(page, { simOnly: true });
  await signIn(page);
  await openNavLink(page, "Analytics");
  await expect(page).toHaveURL(`${appOrigin}/analytics`);
  await expect(page.getByRole("heading", { name: "Analytics", exact: true })).toBeVisible();

  // Default LIVE view with zero LIVE rows must not show simulated data as availability.
  await expect(page.getByRole("heading", { name: "Observed check success rate" })).toBeVisible();
  await expect(page.getByText("Source: LIVE recorded rows · Unattested")).toBeVisible();
  await expect(page.getByText("No LIVE-recorded checks in window")).toBeVisible();
  await expect(page.getByText("Live recorded: 0")).toBeVisible();
  await expect(page.getByText("Simulated: 12")).toBeVisible();
  await expect(page.getByText("Unknown legacy: 3")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(secretUrl);
  await expect(page.locator("body")).not.toContainText("private.internal.example");

  // Switching to simulated shows warning notice, dashed SVG stroke, and honest non-real disclaimer.
  await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/analytics/overview" &&
        url.searchParams.get("source") === "SIMULATED" &&
        response.status() === 200;
    }),
    page.getByRole("button", { name: "Inspect simulated checks" }).click(),
  ]);
  await expect(page.getByText("Source: Simulated fixture data · Not real endpoint checks")).toBeVisible();
  await expect(page.locator("path.chart-line-avg")).toHaveAttribute("stroke-dasharray", "4 3");
  await expect(page.locator("path.chart-line-p95")).toHaveAttribute("stroke-dasharray", "6 4");
  await expect(page.getByLabel("Analytics summary metrics").getByText("91.67%")).toBeVisible();

  // Switching to UNKNOWN waits for the overview request to settle and shows the unverified legacy disclaimer.
  await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/analytics/overview" &&
        url.searchParams.get("source") === "UNKNOWN" &&
        response.status() === 200;
    }),
    page.getByRole("button", { name: "Unknown legacy", exact: true }).click(),
  ]);
  await expect(page.getByText("Source: Unknown legacy provenance · Excluded from live metrics")).toBeVisible();
  await expect(page.getByText("Unknown legacy: 3")).toBeVisible();

  const overviewCalls = seen.filter((r) => r.path === "/api/analytics/overview");
  expect(overviewCalls.map((r) => r.search.get("source"))).toEqual(["LIVE", "SIMULATED", "UNKNOWN"]);
});

test("switches time ranges, renders chart null-bucket gaps, toggles data table, and cancels stale responses", async ({ page }) => {
  const hold24h = deferred();
  let overviewCount = 0;
  const seen = await mockApi(page, {
    intercept: async (req, reply) => {
      if (req.path === "/api/analytics/overview" && req.search.get("range") === "24h" && overviewCount === 0) {
        overviewCount++;
        await hold24h.promise;
        await reply(200, makeOverview("24h", "LIVE"));
        return true;
      }
      if (req.path === "/api/analytics/overview") overviewCount++;
      return false;
    },
  });

  await signIn(page);
  await openNavLink(page, "Analytics");
  await expect(page.getByText("Loading response time trend…")).toBeVisible();

  // Rapidly switch to 30d while initial 24h request is still pending.
  await page.getByRole("button", { name: "30 days", exact: true }).click();
  await expect(page.locator("svg.chart-svg")).toBeVisible();
  await expect(page.locator(".analytics-chart-panel")).toContainText("Last 30 days");

  // Release stale 24h response and verify 30d remains active.
  hold24h.resolve();
  await page.waitForTimeout(100);
  await expect(page.getByRole("button", { name: "30 days", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(page.url()).toContain("range=30d");

  // Chart path must have multiple M commands proving null-bucket gaps (never plotted as 0 ms).
  const avgD = await page.locator("path.chart-line-avg").getAttribute("d");
  expect(avgD).toBeTruthy();
  const moveCommands = (avgD ?? "").match(/M /g) ?? [];
  expect(moveCommands.length).toBeGreaterThanOrEqual(2);
  // Isolated single point at index 5 renders as a circle dot.
  expect(await page.locator("circle.chart-dot-avg").count()).toBeGreaterThanOrEqual(1);

  // Accessible data table toggle reveals 30 rows with — for null buckets.
  await page.getByRole("button", { name: "Show data table" }).click();
  const tableRows = page.locator("table.chart-data-table tbody tr");
  await expect(tableRows).toHaveCount(30);
  await expect(tableRows.nth(2)).toContainText("—");

  // Verify 7d request sends range=7d.
  await page.getByRole("button", { name: "7 days", exact: true }).click();
  await expect(tableRows).toHaveCount(28);
  expect(seen.filter((r) => r.path === "/api/analytics/overview").length).toBe(3);
});

test("supports monitor drill-down from breakdown and Monitors table, history filtering, and pagination", async ({ page }) => {
  const seen = await mockApi(page);
  await signIn(page);

  // Drill down from Monitors row Actions link.
  await openNavLink(page, "Monitors");
  await page.getByText("Actions for Payments API", { exact: true }).click();
  await page.getByRole("link", { name: "Analytics for Payments API" }).click();
  await expect(page).toHaveURL(`${appOrigin}/monitors/${monitorAId}/analytics`);
  await expect(page.getByRole("heading", { name: "Payments API", exact: true })).toBeVisible();
  await expect(page.getByText("Recorded history spans configuration edits and resets")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(secretUrl);
  await expect(page.locator("table.check-history-table").getByText("Timeout", { exact: true }).first()).toBeVisible();
  await expect(page.locator("table.check-history-table").getByText("Unexpected status", { exact: true }).first()).toBeVisible();

  // Unknown source masks legacy diagnostics.
  await page.getByRole("button", { name: "Unknown legacy", exact: true }).click();
  await expect(page.locator("table.check-history-table").getByText("Unrecognized legacy diagnostic", { exact: true }).first()).toBeVisible();

  // Filter status=DOWN resets page and queries backend.
  await page.getByLabel("Check status").selectOption("DOWN");
  await expect(page.getByText("Page 1 of 1")).toBeVisible();
  const lastFiltered = seen.filter((r) => r.path === `/api/monitors/${monitorAId}/checks`).at(-1);
  expect(lastFiltered?.search.get("status")).toBe("DOWN");

  // Reset filter to All statuses and paginate Next -> Previous.
  await page.getByLabel("Check status").selectOption("");
  await expect(page.getByText("Page 1 of 2")).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(page.getByText("Page 1 of 2")).toBeVisible();
});

test("fails closed on mismatched check provenance or monitorId payloads", async ({ page }) => {
  await mockApi(page, {
    intercept: async (req, reply) => {
      if (req.path === `/api/monitors/${monitorAId}/checks`) {
        const bad = makeChecks("24h", "LIVE", null, 1);
        bad.data[0].source = "SIMULATED"; // Claimed LIVE in meta, row says SIMULATED.
        await reply(200, bad);
        return true;
      }
      return false;
    },
  });

  await signIn(page);
  await openNavLink(page, "Analytics");
  await page.getByRole("link", { name: "Payments API" }).click();
  await expect(page.getByText("Could not load check history. Select Retry to try again.")).toBeVisible();
  await expect(page.getByText("200")).toHaveCount(0);
});

test("handles empty accounts and redirects unauthenticated reloads to login", async ({ page }) => {
  await mockApi(page, { emptyAccount: true });
  await signIn(page);
  await openNavLink(page, "Analytics");
  await expect(page.getByRole("heading", { name: "No monitors configured" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to Monitors" })).toBeVisible();

  await page.goto(`/monitors/${monitorBId}/analytics`);
  await expect(page).toHaveURL(`${appOrigin}/login`);
});

test("handles 503 MONITOR_BUSY with manual retry, 404, mismatched payload rejection, and 401 session expiry", async ({ page }) => {
  let overviewAttempts = 0;
  let checksUnconfirmed = true;
  let return401 = false;

  await mockApi(page, {
    intercept: async (req, reply) => {
      if (return401 && req.path === "/api/analytics/overview") {
        await reply(401, { success: false, message: "Invalid or expired access token" });
        return true;
      }
      if (req.path === "/api/analytics/overview") {
        overviewAttempts++;
        if (overviewAttempts === 1) {
          await reply(503, { success: false, code: "MONITOR_BUSY", message: "Monitor change temporarily unavailable" });
          return true;
        }
      }
      if (req.path === `/api/monitors/${monitorAId}/checks` && checksUnconfirmed) {
        checksUnconfirmed = false;
        await reply(503, { success: false, code: "MONITOR_WRITE_UNCONFIRMED", message: "Monitor change outcome could not be confirmed" });
        return true;
      }
      return false;
    },
  });

  await signIn(page);
  await openNavLink(page, "Analytics");
  await expect(page.getByText("Analytics is temporarily busy. Wait a moment and select Retry.")).toBeVisible();
  // Confirm zero automatic retry loop.
  await page.waitForTimeout(300);
  expect(overviewAttempts).toBe(1);

  // Manual Retry succeeds.
  await page.getByRole("button", { name: "Retry analytics" }).click();
  await expect(page.locator("svg.chart-svg")).toBeVisible();
  expect(overviewAttempts).toBe(2);

  // Navigate to monitor A via breakdown link -> check history 503 unconfirmed -> Retry succeeds.
  await page.getByRole("link", { name: "Payments API" }).click();
  await expect(page.getByText("A recent monitor change is still being confirmed. Wait a moment and select Retry.")).toBeVisible();
  await page.getByRole("button", { name: "Retry check history" }).click();
  await expect(page.getByText("Page 1 of 2")).toBeVisible();

  // Navigate to unavailable monitor B -> 404 screen.
  await openNavLink(page, "Analytics");
  await page.getByRole("link", { name: "Catalog API" }).click();
  await expect(page.getByRole("heading", { name: "Monitor unavailable" })).toBeVisible();

  // 401 session expiry redirects to /login with notice.
  return401 = true;
  await page.getByRole("link", { name: "Back to Analytics" }).click();
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await expect(page.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
});

test("meets keyboard navigation, contrast, and responsive reflow across 320px–1440px", async ({ page }) => {
  await mockApi(page);
  await signIn(page);
  await openNavLink(page, "Analytics");
  await expect(page.locator("svg.chart-svg")).toBeVisible();

  // Navigate via keyboard Tab so Chromium displays genuine :focus-visible outline.
  const toggleBtn = page.getByRole("button", { name: "Show data table" });
  await page.getByRole("button", { name: "Refresh analytics" }).focus();
  let focusedToggle = false;
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press("Tab");
    if (await toggleBtn.evaluate((el) => document.activeElement === el)) {
      focusedToggle = true;
      break;
    }
  }
  expect(focusedToggle).toBe(true);
  await expect(toggleBtn).toBeFocused();
  const outlineStyle = await toggleBtn.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outlineStyle).not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Hide data table" })).toBeVisible();

  // Contrast sanity check on key surfaces.
  const ratios = await page.evaluate(() => {
    function luminance(color: string) {
      const channels = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      return channels.reduce((sum, byte, index) => {
        const srgb = byte / 255;
        const c = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
        return sum + c * [0.2126, 0.7152, 0.0722][index];
      }, 0);
    }
    function ratio(fgSelector: string, bgSelector: string) {
      const fg = getComputedStyle(document.querySelector(fgSelector)!).color;
      const bg = getComputedStyle(document.querySelector(bgSelector)!).backgroundColor;
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }
    return [
      ratio(".provenance-title", ".provenance-notice-neutral"),
      ratio(".segmented-button[aria-pressed='true']", ".segmented-button[aria-pressed='true']"),
      ratio(".metric-number", ".metric-panel"),
    ];
  });
  for (const r of ratios) expect(r).toBeGreaterThanOrEqual(4.5);

  // Reflow across all six required widths with zero horizontal overflow.
  for (const width of [320, 390, 768, 960, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `Horizontal overflow at ${width}px on /analytics`).toBeLessThanOrEqual(0);
  }

  await page.getByRole("link", { name: "Payments API" }).click();
  await expect(page.getByRole("heading", { name: "Payments API", exact: true })).toBeVisible();
  for (const width of [320, 390, 768, 960, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `Horizontal overflow at ${width}px on /monitors/:id/analytics`).toBeLessThanOrEqual(0);
  }
});
