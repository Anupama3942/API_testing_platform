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
const monitorId = "22222222-2222-4222-8222-222222222222";
const incidentOpenId = "44444444-4444-4444-8444-444444444444";
const notifOpenId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const notifResolvedId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const notifSimId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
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
  return {
    source,
    provenanceClass:
      source === "LIVE"
        ? "LIVE_RECORDED"
        : source === "SIMULATED"
          ? "SIMULATED_FIXTURE"
          : "UNKNOWN_LEGACY",
    eligibleForLiveAlerts: source === "LIVE",
    attestationStatus: "UNATTESTED",
    disclaimer:
      source === "LIVE"
        ? "Alert generated from source=LIVE check observations only."
        : source === "SIMULATED"
          ? "Simulated fixture alert only."
          : "Legacy alert with unknown provenance.",
  };
}

function makeNotifications() {
  const monitor = {
    id: monitorId,
    name: "Billing API",
    method: "GET",
    isActive: true,
    status: "DOWN",
    statusSource: "LIVE",
  };
  return [
    {
      id: notifOpenId,
      incidentId: incidentOpenId,
      eventType: "INCIDENT_OPENED",
      source: "LIVE" as CheckSource,
      provenance: provenanceFor("LIVE"),
      title: "Incident opened",
      message: "Two consecutive checks exceeded the configured request timeout.",
      isRead: false,
      readAt: null as string | null,
      createdAt: "2026-12-24T10:02:00.000Z",
      incident: {
        id: incidentOpenId,
        status: "OPEN",
        errorCode: "TIMEOUT",
        startedAt: "2026-12-24T10:01:00.000Z",
        resolvedAt: null,
        monitor,
      },
    },
    {
      id: notifResolvedId,
      incidentId: incidentOpenId,
      eventType: "INCIDENT_RESOLVED",
      source: "LIVE" as CheckSource,
      provenance: provenanceFor("LIVE"),
      title: "Incident resolved",
      message: "Two consecutive qualifying UP checks resolved the open incident.",
      isRead: true,
      readAt: "2026-12-24T10:05:00.000Z" as string | null,
      createdAt: "2026-12-24T10:04:00.000Z",
      incident: {
        id: incidentOpenId,
        status: "RESOLVED",
        errorCode: "TIMEOUT",
        startedAt: "2026-12-24T10:01:00.000Z",
        resolvedAt: "2026-12-24T10:04:00.000Z",
        monitor,
      },
    },
    {
      id: notifSimId,
      incidentId: incidentOpenId,
      eventType: "INCIDENT_OPENED",
      source: "SIMULATED" as CheckSource,
      provenance: provenanceFor("SIMULATED"),
      title: "Simulated: Incident opened",
      message: "Two consecutive checks returned an unexpected HTTP status code. (Simulated fixture event, not a real outage.)",
      isRead: false,
      readAt: null as string | null,
      createdAt: "2026-12-24T09:50:00.000Z",
      incident: {
        id: incidentOpenId,
        status: "OPEN",
        errorCode: "UNEXPECTED_STATUS",
        startedAt: "2026-12-24T09:49:00.000Z",
        resolvedAt: null,
        monitor,
      },
    },
  ];
}

async function fulfillJson(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: {
      "Access-Control-Allow-Origin": appOrigin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(body),
  });
}

async function setupApi(
  page: Page,
  options: { failListOnce?: boolean; paginate?: boolean } = {},
) {
  const token = createToken();
  const items = makeNotifications();
  let failLeft = options.failListOnce ? 1 : 0;

  const unreadSummary = () => {
    const bySource = { LIVE: 0, SIMULATED: 0, UNKNOWN: 0 };
    for (const item of items) {
      if (!item.isRead) bySource[item.source]++;
    }
    return {
      unreadCount: bySource.LIVE + bySource.SIMULATED + bySource.UNKNOWN,
      unreadBySource: bySource,
    };
  };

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
        data: [{ id: monitorId, name: "Billing API", url: secretUrl, method: "GET", interval: 60, timeout: 5000, expectedStatus: 200, isActive: true, status: "DOWN", statusSource: "LIVE", createdAt: profile.createdAt, updatedAt: profile.createdAt }],
        pagination: { page: 1, limit: 5, total: 1, totalPages: 1 },
      });
      return;
    }
    if (url.pathname === "/api/health") {
      await fulfillJson(route, 200, { status: "UP", service: "API", version: "0.1.0", timestamp: new Date().toISOString() });
      return;
    }
    if (url.pathname === "/api/health/database") {
      await fulfillJson(route, 200, { status: "UP", connection: "CONNECTED", responseTime: 8, unit: "ms", timestamp: new Date().toISOString() });
      return;
    }
    if (url.pathname === "/api/notifications/unread-count") {
      await fulfillJson(route, 200, { success: true, data: unreadSummary() });
      return;
    }
    const readMatch = /^\/api\/notifications\/([^/]+)\/read$/.exec(url.pathname);
    if (readMatch && req.method() === "PATCH") {
      const target = items.find((i) => i.id === readMatch[1]);
      if (!target) {
        await fulfillJson(route, 404, { success: false, message: "Notification unavailable" });
        return;
      }
      if (!target.isRead) {
        target.isRead = true;
        target.readAt = "2026-12-24T10:10:00.000Z";
      }
      await fulfillJson(route, 200, { success: true, data: target });
      return;
    }
    if (url.pathname === "/api/notifications") {
      if (failLeft > 0) {
        failLeft--;
        await fulfillJson(route, 500, { success: false, message: "Internal error" });
        return;
      }
      const source = url.searchParams.get("source") as CheckSource | null;
      const unreadOnly = url.searchParams.get("unreadOnly") === "true";
      const pageNum = Number(url.searchParams.get("page") ?? "1");
      const limit = Number(url.searchParams.get("limit") ?? "20");

      if (options.paginate) {
        const all = Array.from({ length: 22 }, (_, i) => ({
          ...items[0],
          id: `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, "0")}`,
          isRead: true,
          readAt: "2026-12-24T10:05:00.000Z",
        }));
        const slice = all.slice((pageNum - 1) * limit, pageNum * limit);
        await fulfillJson(route, 200, {
          success: true,
          data: {
            notifications: slice,
            ...unreadSummary(),
            pagination: { page: pageNum, limit, total: 22, totalPages: 2 },
          },
        });
        return;
      }

      const filtered = items.filter((item) => {
        if (source && item.source !== source) return false;
        if (unreadOnly && item.isRead) return false;
        return true;
      });
      await fulfillJson(route, 200, {
        success: true,
        data: {
          notifications: filtered,
          ...unreadSummary(),
          pagination: {
            page: pageNum,
            limit,
            total: filtered.length,
            totalPages: Math.ceil(filtered.length / limit),
          },
        },
      });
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

test("shows notification bell unread count, separates provenance, marks read, and never leaks URLs", async ({ page }) => {
  await setupApi(page);
  await signIn(page);

  const bell = page.getByRole("link", { name: "Notifications, 2 unread" });
  await expect(bell).toBeVisible();
  await bell.click();

  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
  await expect(page.getByText("Incident opened", { exact: true })).toBeVisible();
  await expect(page.getByText("Incident resolved", { exact: true })).toBeVisible();
  await expect(page.getByText("Simulated: Incident opened")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("private.internal.example");

  // Mark the first unread LIVE notification as read and verify header bell updates to 1 unread
  await page.getByRole("button", { name: "Mark as read" }).first().click();
  await expect(page.getByText("Notification marked as read.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Notifications, 1 unread" })).toBeVisible();

  // Filter to Unread only -> only Simulated unread remains
  await page.getByRole("button", { name: "Unread only" }).click();
  await expect(page.getByText("Simulated: Incident opened")).toBeVisible();
  await expect(page.getByText("Incident resolved", { exact: true })).toHaveCount(0);

  // Unknown legacy empty state
  await page.getByRole("button", { name: "Unknown legacy" }).click();
  await expect(page.getByText("No unread notifications match these filters.")).toBeVisible();
});

test("supports error retry, pagination, and protects signed-out route", async ({ page }) => {
  await page.goto(`${appOrigin}/notifications`);
  await expect(page).toHaveURL(/\/login$/);

  await setupApi(page, { failListOnce: true, paginate: true });
  await signIn(page);
  await page.getByRole("link", { name: /Notifications/ }).first().click();

  await expect(page.getByText(/Could not load notifications/i)).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Page 1 of 2 (22 total)")).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 2 (22 total)")).toBeVisible();
});
