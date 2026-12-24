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
const bearer = `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(
  JSON.stringify({ sub: profile.id, exp: Math.floor(Date.now() / 1000) + 3600 }),
).toString("base64url")}.fixture-sig`;
const password = "fixture-password-only";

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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

async function setupApi(
  page: Page,
  options: {
    failGetOnce?: boolean;
    failPatch?: "busy" | "bad-request" | "401";
    holdGet?: Promise<void>;
    holdPatch?: Promise<void>;
  } = {},
) {
  let prefs = {
    incidentOpenedEnabled: true,
    incidentResolvedEnabled: true,
    updatedAt: null as string | null,
  };
  let failGetLeft = options.failGetOnce ? 1 : 0;
  let patchCalls = 0;
  let getCalls = 0;
  const seenAuth: boolean[] = [];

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
      await fulfillJson(route, 200, { success: true, data: { accessToken: bearer, tokenType: "Bearer", user: profile } });
      return;
    }
    if (url.pathname === "/api/auth/me") {
      await fulfillJson(route, 200, { success: true, data: profile });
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
    if (url.pathname === "/api/monitors") {
      await fulfillJson(route, 200, {
        success: true,
        data: [],
        pagination: { page: 1, limit: 5, total: 0, totalPages: 0 },
      });
      return;
    }
    if (url.pathname === "/api/notifications/unread-count") {
      await fulfillJson(route, 200, {
        success: true,
        data: { unreadCount: 0, unreadBySource: { LIVE: 0, SIMULATED: 0, UNKNOWN: 0 } },
      });
      return;
    }
    if (url.pathname === "/api/notification-preferences") {
      seenAuth.push(req.headers().authorization === `Bearer ${bearer}`);
      if (req.method() === "GET") {
        const call = ++getCalls;
        if (call === 1 && options.holdGet) await options.holdGet;
        if (failGetLeft > 0) {
          failGetLeft--;
          await fulfillJson(route, 500, { success: false, message: "Internal error" });
          return;
        }
        await fulfillJson(route, 200, { success: true, data: prefs });
        return;
      }
      if (req.method() === "PATCH") {
        patchCalls++;
        if (options.holdPatch) await options.holdPatch;
        if (options.failPatch === "busy") {
          options.failPatch = undefined;
          await fulfillJson(route, 503, { success: false, code: "MONITOR_BUSY", message: "Busy" });
          return;
        }
        if (options.failPatch === "bad-request") {
          await fulfillJson(route, 400, { success: false, message: "Validation failed" });
          return;
        }
        if (options.failPatch === "401") {
          await fulfillJson(route, 401, { success: false, message: "Expired" });
          return;
        }
        const body = req.postDataJSON() as { incidentOpenedEnabled?: boolean; incidentResolvedEnabled?: boolean };
        prefs = {
          incidentOpenedEnabled: body.incidentOpenedEnabled ?? prefs.incidentOpenedEnabled,
          incidentResolvedEnabled: body.incidentResolvedEnabled ?? prefs.incidentResolvedEnabled,
          updatedAt: "2026-12-24T12:00:00.000Z",
        };
        await fulfillJson(route, 200, { success: true, data: prefs });
        return;
      }
    }
    await fulfillJson(route, 404, { success: false, message: "Not found" });
  });

  return { getPatchCalls: () => patchCalls, seenAuth };
}

async function signIn(page: Page) {
  await page.goto(`${appOrigin}/login`);
  await page.getByLabel("Email address", { exact: true }).fill(profile.email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
}

async function openSettings(page: Page) {
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Dashboard sections" })
    .getByRole("link", { name: "Notification settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Notification settings", exact: true })).toBeVisible();
}

test("protects route, toggles preferences independently, supports keyboard, and prevents duplicate submits", async ({ page }) => {
  await page.goto(`${appOrigin}/settings/notifications`);
  await expect(page).toHaveURL(/\/login$/);

  const patchGate = deferred();
  const state = await setupApi(page, { holdPatch: patchGate.promise });
  await signIn(page);
  await openSettings(page);

  const openedSwitch = page.getByRole("switch", { name: "Incident opened alerts" });
  const resolvedSwitch = page.getByRole("switch", { name: "Incident resolved alerts" });
  await expect(openedSwitch).toHaveAttribute("aria-checked", "true");
  await expect(resolvedSwitch).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("Using default settings (both alert types enabled).")).toBeVisible();

  // Keyboard Tab so Chromium triggers genuine :focus-visible outline, then toggle via Space
  await page.getByRole("button", { name: "Refresh" }).focus();
  let focusedSwitch = false;
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    if (await openedSwitch.evaluate((el) => document.activeElement === el)) {
      focusedSwitch = true;
      break;
    }
  }
  expect(focusedSwitch).toBe(true);
  await expect(openedSwitch).toBeFocused();
  expect(await openedSwitch.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
  await page.keyboard.press("Space");
  await expect(openedSwitch).toBeDisabled();
  await expect(resolvedSwitch).toBeDisabled();
  patchGate.resolve();
  await expect(page.getByText("Notification preferences saved.")).toBeVisible();
  await expect(openedSwitch).toHaveAttribute("aria-checked", "false");
  await expect(resolvedSwitch).toHaveAttribute("aria-checked", "true");
  expect(state.getPatchCalls()).toBe(1);
  expect(state.seenAuth.every(Boolean)).toBe(true);

  // Reflow across approved widths including 320px
  for (const width of [320, 390, 768, 960, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `Overflow at ${width}px on /settings/notifications`).toBeLessThanOrEqual(0);
  }
});

test("handles load retry, 503 busy manual retry, 400 validation error, and 401 expiry", async ({ page }) => {
  await setupApi(page, { failGetOnce: true, failPatch: "busy" });
  await signIn(page);
  await openSettings(page);

  await expect(page.getByText(/Could not load notification settings/i)).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  const resolvedSwitch = page.getByRole("switch", { name: "Incident resolved alerts" });
  await expect(resolvedSwitch).toHaveAttribute("aria-checked", "true");

  // 503 MONITOR_BUSY offers manual Retry without overwriting prior state
  await resolvedSwitch.click();
  await expect(page.getByText(/temporarily busy/i)).toBeVisible();
  await expect(resolvedSwitch).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Notification preferences saved.")).toBeVisible();
  await expect(resolvedSwitch).toHaveAttribute("aria-checked", "false");
});

test("handles 400 rejection without retry loop and redirects on 401", async ({ page }) => {
  await setupApi(page, { failPatch: "bad-request" });
  await signIn(page);
  await openSettings(page);

  const openedSwitch = page.getByRole("switch", { name: "Incident opened alerts" });
  await openedSwitch.click();
  await expect(page.getByText(/rejected because the request was invalid/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);

  // Separate context for 401 redirect
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await setupApi(page, { failPatch: "401" });
  await signIn(page);
  await openSettings(page);
  await page.getByRole("switch", { name: "Incident opened alerts" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
});
