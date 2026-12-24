import { Buffer } from "node:buffer";
import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { appOrigin, testApiOrigin } from "../playwright.config";

const secretFixture = "test-password-only";
const profile = { id: "account-fixture", name: "Avery Chen", email: "avery@example.test", createdAt: "2026-06-01T12:00:00Z" };
const timestamp = "2026-12-22T10:00:00Z";
const success = (data: unknown) => ({ success: true, data });

function tokenFixture(expiry: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: expiry })).toString("base64url");
  return `fixture.${payload}.not-a-signature`;
}

function summary(total = 8, firstMonitorName = "Public API") {
  return {
    success: true,
    pagination: { page: 1, limit: 5, total, totalPages: Math.ceil(total / 5) },
    data: total === 0 ? [] : [
      { id: "monitor-fixture", name: firstMonitorName, method: "GET", status: "PENDING", isActive: true },
      { id: "monitor-2", name: "Documentation", method: "HEAD", status: "UP", statusSource: "LIVE", isActive: false },
      { id: "monitor-3", name: "Search", method: "GET", status: "DOWN", statusSource: "LIVE", isActive: true },
      { id: "monitor-4", name: "Gateway", method: "GET", status: "PENDING", isActive: true },
      { id: "monitor-5", name: "Catalog", method: "GET", status: "PENDING", isActive: true },
    ],
  };
}

async function mockApi(page: Page, options: {
  exp?: number;
  handle?: (path: string, reply: (status: number, json: unknown) => Promise<void>) => Promise<boolean>;
} = {}) {
  const bearer = tokenFixture(options.exp ?? Math.floor(Date.now() / 1000) + 600);
  const seen: Array<{ path: string; authenticated: boolean; hasBody: boolean }> = [];
  const headers = {
    "access-control-allow-origin": appOrigin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
  };
  async function respond(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname + url.search;
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }

    const authorization = request.headers().authorization;
    const isPrivate = url.pathname === "/api/auth/me" || url.pathname === "/api/monitors" || url.pathname === "/api/notifications/unread-count";
    seen.push({ path, authenticated: Boolean(authorization), hasBody: request.postData() !== null });
    expect(isPrivate ? authorization === `Bearer ${bearer}` : authorization === undefined).toBe(true);
    const reply = (status: number, json: unknown) => route.fulfill({ status, json, headers });
    if (await options.handle?.(path, reply)) return;

    switch (path) {
      case "/api/auth/register":
        await reply(201, success(profile));
        break;
      case "/api/auth/login":
        await reply(200, success({ accessToken: bearer, tokenType: "Bearer", user: profile }));
        break;
      case "/api/auth/me":
        await reply(200, success(profile));
        break;
      case "/api/notifications/unread-count":
        await reply(200, success({ unreadCount: 0, unreadBySource: { LIVE: 0, SIMULATED: 0, UNKNOWN: 0 } }));
        break;
      case "/api/monitors?page=1&limit=5":
        await reply(200, summary());
        break;
      case "/api/health":
        await reply(200, { status: "UP", service: "API Monitoring Platform", version: "0.1.0", timestamp });
        break;
      case "/api/health/database":
        await reply(200, { status: "UP", connection: "CONNECTED", responseTime: 9, unit: "ms", timestamp });
        break;
      default:
        await reply(404, { success: false, message: "Unknown fixture route" });
    }
  }
  await page.route(`${testApiOrigin}/api/**`, respond);
  return seen;
}

async function submitLogin(page: Page, passwordValue = secretFixture) {
  await expect(page).toHaveURL(`${appOrigin}/login`);
  const panel = page.getByRole("region", { name: "Sign in", exact: true });
  await expect(panel.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  const email = panel.getByLabel("Email address", { exact: true });
  const password = panel.getByLabel("Password", { exact: true });
  await email.fill(profile.email);
  await password.fill(passwordValue);
  await expect(email).toHaveValue(profile.email);
  await expect.poll(async () => (await password.inputValue()) === passwordValue).toBe(true);
  await panel.getByRole("button", { name: "Sign in", exact: true }).click();
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

type ContrastPair = [selector: string, foreground: "color" | "borderTopColor" | "outlineColor", surface: string];

function renderedContrast(pairs: ContrastPair[]): number[] {
  function luminance(color: string) {
    const channels = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    return channels.reduce((sum, byte, index) => {
      const srgb = byte / 255;
      const component = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      return sum + component * [0.2126, 0.7152, 0.0722][index];
    }, 0);
  }

  const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
  return pairs.map(([foreground, property, surface]) => {
    const values = [luminance(style(foreground)[property]), luminance(style(surface).backgroundColor)];
    return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
  });
}

test("guards deep links and routes unknown pages to a useful destination", async ({ page }) => {
  const seen = await mockApi(page);
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Overview" })).toHaveCount(0);
  expect(seen).toEqual([]);
  await page.goto("/missing");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.getByRole("link", { name: "Go to sign in" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("validates registration and verifies the profile before displaying the dashboard", async ({ page }) => {
  const gate = deferred();
  const seen = await mockApi(page, {
    handle: async (path, reply) => {
      if (path !== "/api/auth/me") return false;
      await gate.promise;
      await reply(200, success(profile));
      return true;
    },
  });
  await page.goto("/register");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Enter a valid email address.")).toBeVisible();
  await expect(page.getByLabel("Full name")).toBeFocused();
  expect(seen).toEqual([]);
  await page.getByLabel("Full name").fill(profile.name);
  await page.getByLabel("Email address").fill(profile.email);
  await page.getByLabel("Password", { exact: true }).fill(secretFixture);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("status")).toHaveText("Account created. Sign in to continue.");
  await submitLogin(page);
  await expect.poll(() => seen.some((item) => item.path === "/api/auth/me")).toBe(true);
  await expect(page.getByRole("heading", { name: "Overview" })).toHaveCount(0);
  gate.release();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByText("8", { exact: true })).toBeVisible();
  await expect(page.getByRole("table")).toContainText("Public API");
  await expect(page.getByRole("table")).toContainText("Not checked");
  await expect(page.getByText(profile.email)).toBeVisible();
  expect(seen.filter((item) => item.path === "/api/auth/me")).toEqual([
    { path: "/api/auth/me", authenticated: true, hasBody: false },
  ]);
  await expect(page.getByRole("region", { name: "Platform API" })).toContainText("Operational");
  await expect(page.getByRole("region", { name: "Database connection" })).toContainText("Database probe time: 9 ms");
  expect(await page.evaluate(() =>
    localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === "")).toBe(true);
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText(profile.email)).toHaveCount(0);
});

test("preserves auth contracts for duplicate registration and invalid login", async ({ page }) => {
  const seen = await mockApi(page, { handle: async (path, reply) => {
    if (path !== "/api/auth/login" && path !== "/api/auth/register") return false;
    await reply(path.endsWith("login") ? 401 : 409, { success: false });
    return true;
  } });
  await page.goto("/register");
  await page.getByLabel("Full name").fill(profile.name);
  await page.getByLabel("Email address").fill(profile.email);
  await page.getByLabel("Password", { exact: true }).fill(secretFixture);
  await page.getByRole("button", { name: "Create account" }).click();
  const registerPanel = page.getByRole("region", { name: "Create an account", exact: true });
  await expect(registerPanel.getByRole("alert").filter({
    hasText: "An account already uses this email.",
  })).toBeVisible();
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  const invalidPassword = "invalid-test-password";
  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      response.url() === `${testApiOrigin}/api/auth/login` && response.request().method() === "POST"),
    submitLogin(page, invalidPassword),
  ]);
  const submitted = response.request().postDataJSON();
  expect(submitted.email === profile.email && submitted.password === invalidPassword).toBe(true);
  expect(response.status()).toBe(401);
  const loginPanel = page.getByRole("region", { name: "Sign in", exact: true });
  await expect(loginPanel.getByRole("alert").filter({
    hasText: /^The email or password is incorrect\.$/,
  })).toBeVisible();
  await expect(loginPanel.getByLabel("Email address", { exact: true })).toHaveAttribute("aria-invalid", "false");
  await expect(loginPanel.getByLabel("Password", { exact: true })).toHaveValue("");
  expect(seen.map(({ path }) => path)).toEqual(["/api/auth/register", "/api/auth/login"]);
});

test("does not open the dashboard when profile verification fails", async ({ page }) => {
  await mockApi(page, { handle: async (path, reply) => {
    if (path !== "/api/auth/me") return false;
    await reply(503, { success: false });
    return true;
  } });
  await page.goto("/login");
  await submitLogin(page);
  await expect(page.getByRole("alert")).toHaveText("Could not sign in. Try again.");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toHaveCount(0);
});

test("keeps the session on retryable monitor failures and clears it on protected 401", async ({ page }) => {
  let nextStatus = 500;
  await mockApi(page, { handle: async (path, reply) => {
    if (!path.startsWith("/api/monitors")) return false;
    await reply(nextStatus, { success: false });
    return true;
  } });
  await page.goto("/login");
  await submitLogin(page);
  await expect(page.getByRole("alert")).toContainText("Could not load monitors");
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("region", { name: "Platform API" })).toContainText("Operational");
  nextStatus = 401;
  await page.getByRole("button", { name: "Refresh monitors" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("status")).toHaveText("Your session ended. Sign in again to continue.");
});

test("handles empty monitors and a disconnected database independently", async ({ page }) => {
  let connected = false;
  await mockApi(page, { handle: async (path, reply) => {
    if (path.startsWith("/api/monitors")) {
      await reply(200, summary(0));
      return true;
    }
    if (path === "/api/health/database" && !connected) {
      await reply(503, { status: "DOWN", connection: "DISCONNECTED", timestamp });
      return true;
    }
    return false;
  } });
  await page.goto("/login");
  await submitLogin(page);
  await expect(page.getByText("No monitors configured")).toBeVisible();
  await expect(page.getByText("0", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Database connection" })).toContainText("Unavailable");
  connected = true;
  await page.getByRole("button", { name: "Retry database connection" }).click();
  await expect(page.getByRole("region", { name: "Database connection" })).toContainText("Operational");
  await expect(page.getByText("No monitors configured")).toBeVisible();
});

test("expires an idle session without persisting or refreshing it", async ({ page }) => {
  const now = new Date("2026-12-22T10:00:00Z");
  await page.clock.install({ time: now });
  await mockApi(page, { exp: Math.floor(now.getTime() / 1000) + 120 });
  await page.goto("/login");
  await submitLogin(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.clock.fastForward(121_000);
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("status")).toContainText("Your session ended");
});

test("sign-out cancels pending work and an old response cannot end a later session", async ({ page }) => {
  const releaseOld = deferred();
  const oldHandled = deferred();
  const previousMonitor = "Previous session only";
  let calls = 0;
  const seen = await mockApi(page, { handle: async (path, reply) => {
    if (!path.startsWith("/api/monitors") || ++calls > 2) return false;
    if (calls === 1) {
      await reply(200, summary(8, previousMonitor));
      return true;
    }
    await releaseOld.promise;
    try {
      await reply(401, { success: false });
    } catch {
      // Chromium may discard an intercepted request after its AbortSignal fires.
    } finally {
      oldHandled.release();
    }
    return true;
  } });
  await page.goto("/login");
  await submitLogin(page);
  await expect(page.getByRole("table")).toContainText(previousMonitor);
  const [pendingMonitor] = await Promise.all([
    page.waitForRequest((request) => request.method() === "GET" &&
      request.url() === `${testApiOrigin}/api/monitors?page=1&limit=5`),
    page.getByRole("button", { name: "Refresh monitors" }).click(),
  ]);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect.poll(() => pendingMonitor.failure()?.errorText).toBe("net::ERR_ABORTED");

  await submitLogin(page);
  await expect(page.getByRole("table")).toContainText("Public API");
  releaseOld.release();
  await oldHandled.promise;
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("table")).toContainText("Public API");
  await expect(page.getByText(previousMonitor, { exact: true })).toHaveCount(0);

  const historyLength = await page.evaluate(() => history.length);
  const menu = page.getByRole("button", { name: "Open navigation", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Dashboard sections" })
    .getByRole("link", { name: "Account", exact: true }).click();
  await expect(page).toHaveURL(`${appOrigin}/dashboard#account`);
  expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${appOrigin}/login`);
  const requestsAfterLogout = seen.length;
  await Promise.all([
    page.waitForURL(`${appOrigin}/dashboard`, { waitUntil: "commit" }),
    page.goBack({ waitUntil: "commit" }),
  ]);
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toHaveCount(0);
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect(page.getByText(profile.email, { exact: true })).toHaveCount(0);
  expect(seen.slice(requestsAfterLogout).some(({ authenticated }) => authenticated)).toBe(false);
});

test("keeps focus visible, component contrast readable and the layout within the viewport", async ({ page }) => {
  await mockApi(page);
  await page.goto("/login");
  await page.getByLabel("Email address").focus();
  await expect(page.getByLabel("Email address")).toBeFocused();
  await expect(page.getByLabel("Email address")).toHaveCSS("outline-style", "solid");
  const [inputBorder, focus, caption, button] = await page.evaluate(renderedContrast, [
    ["input", "borderTopColor", ".auth-panel"],
    ["input", "outlineColor", ".auth-panel"],
    [".auth-caption", "color", ".auth-panel"],
    [".auth-submit", "color", ".auth-submit"],
  ] satisfies ContrastPair[]);
  expect(inputBorder).toBeGreaterThanOrEqual(3);
  expect(focus).toBeGreaterThanOrEqual(3);
  expect(caption).toBeGreaterThanOrEqual(4.5);
  expect(button).toBeGreaterThanOrEqual(4.5);

  await submitLogin(page);
  await expect(page.getByRole("table")).toBeVisible();
  const statusContrast = await page.evaluate(renderedContrast, [
    [".status-pending", "color", ".table-panel"],
    [".status-up", "color", ".table-panel"],
    [".status-down", "color", ".table-panel"],
    ["thead th", "color", "thead"],
    [".account-panel dt", "color", ".account-panel"],
  ] satisfies ContrastPair[]);
  expect(Math.min(...statusContrast)).toBeGreaterThanOrEqual(4.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) {
    await menu.click();
    const nav = page.getByRole("navigation", { name: "Dashboard sections" });
    await expect(nav).toBeVisible();
    await nav.getByRole("link", { name: "Account" }).focus();
    await page.keyboard.press("Escape");
    await expect(nav).toBeHidden();
    await expect(menu).toBeFocused();
  }
});
