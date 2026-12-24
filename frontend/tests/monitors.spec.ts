import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { appOrigin, testApiOrigin } from "../playwright.config";
import type { MonitorDetail, MonitorFields } from "../src/api/contracts";

const timestamp = "2026-12-22T10:00:00Z";
const profile = { id: "owner-fixture", name: "Avery Chen", email: "avery@example.test", createdAt: timestamp };
const destination = "https://example.test/health";
const password = "fixture-password-only";
const defaults: MonitorFields = {
  name: "Search API", url: destination, method: "GET", timeout: 5000, interval: 60, expectedStatus: 200, isActive: true,
};

function monitor(name: string, input: Partial<MonitorDetail> = {}): MonitorDetail {
  return { ...defaults, status: "PENDING", statusSource: "UNKNOWN", id: randomUUID(), name, ...input };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

type RequestInfo = {
  path: string;
  method: string;
  query: URLSearchParams;
  body?: Partial<MonitorFields>;
};

async function fixture(page: Page, rows: MonitorDetail[], options: {
  expiry?: number;
  intercept?: (info: RequestInfo, reply: (status: number, data?: unknown) => Promise<void>) => Promise<boolean>;
} = {}) {
  const requests: RequestInfo[] = [];
  const exp = options.expiry ?? Math.floor(Date.now() / 1000) + 600;
  const bearer = `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.test-only`;
  const headers = {
    "access-control-allow-origin": appOrigin,
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
  };
  await page.route(`${testApiOrigin}/api/**`, async (route: Route) => {
    const request = route.request();
    const { pathname: path, searchParams: query } = new URL(request.url());
    const method = request.method();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    const reply = (status: number, json?: unknown) => route.fulfill({ status, headers, json });
    const protectedApi = path.startsWith("/api/monitors") || path === "/api/auth/me" || path === "/api/notifications/unread-count";
    const auth = request.headers().authorization;
    expect(protectedApi ? auth === `Bearer ${bearer}` : auth === undefined).toBe(true);
    const body = path.startsWith("/api/monitors") && (method === "POST" || method === "PATCH")
      ? request.postDataJSON() as Partial<MonitorFields> : undefined;
    const info = { method, path, query, body };
    requests.push(info);
    if (await options.intercept?.(info, reply)) return;

    if (path === "/api/auth/login") return reply(200, {
      success: true, data: { accessToken: bearer, tokenType: "Bearer", user: profile },
    });
    if (path === "/api/auth/me") return reply(200, { success: true, data: profile });
    if (path === "/api/notifications/unread-count" && method === "GET") return reply(200, {
      success: true, data: { unreadCount: 0, unreadBySource: { LIVE: 0, SIMULATED: 0, UNKNOWN: 0 } },
    });
    if (path === "/api/health") return reply(200, { status: "UP", service: "API", version: "1", timestamp });
    if (path === "/api/health/database") return reply(200, {
      status: "UP", connection: "CONNECTED", responseTime: 9, unit: "ms", timestamp,
    });
    if (path === "/api/monitors" && method === "GET") {
      const index = Number(query.get("page") ?? 1);
      const limit = Number(query.get("limit") ?? 10);
      const matches = rows.filter((row) => row.name.toLowerCase().includes(query.get("search")?.toLowerCase() ?? "") &&
        (!query.has("status") || query.get("status") === row.status) &&
        (!query.has("isActive") || query.get("isActive") === String(row.isActive)));
      return reply(200, {
        success: true,
        data: matches.slice((index - 1) * limit, index * limit),
        pagination: { page: index, limit, total: matches.length, totalPages: Math.ceil(matches.length / limit) },
      });
    }
    if (path === "/api/monitors" && method === "POST") {
      const created = monitor(body?.name ?? "New monitor", body);
      rows.unshift(created);
      return reply(201, { success: true, data: created });
    }

    const index = rows.findIndex(({ id }) => path === `/api/monitors/${id}`);
    if (index === -1) return reply(404, { success: false, message: "Monitor unavailable" });
    if (method === "DELETE") {
      rows.splice(index, 1);
      return reply(204);
    }
    if (method === "PATCH") rows[index] = { ...rows[index], ...body };
    return reply(200, { success: true, data: rows[index] });
  });
  return requests;
}

async function login(page: Page) {
  await expect(page).toHaveURL(`${appOrigin}/login`);
  const panel = page.getByRole("region", { name: "Sign in", exact: true });
  await panel.getByLabel("Email address").fill(profile.email);
  await panel.getByLabel("Password", { exact: true }).fill(password);
  await panel.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
}

async function navigateTo(page: Page, name: "Overview" | "Monitors") {
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("link", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function openMonitors(page: Page) {
  await page.goto("/login");
  await login(page);
  await navigateTo(page, "Monitors");
}

async function createDraft(page: Page, name: string) {
  await page.getByRole("button", { name: "New monitor", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Destination URL").fill(destination);
}

async function rowAction(page: Page, action: string, name: string) {
  await page.getByText(`Actions for ${name}`, { exact: true }).click();
  await page.getByRole("button", { name: `${action} ${name}`, exact: true }).click();
}

test("protects the route and distinguishes an empty account from filter results", async ({ page }) => {
  const requests = await fixture(page, []);
  await page.goto("/monitors");
  await expect(page).toHaveURL(`${appOrigin}/login`);
  expect(requests).toHaveLength(0);
  await login(page);
  await navigateTo(page, "Monitors");
  await expect(page.getByText("No monitors configured.")).toBeVisible();
  await page.getByLabel("Activity", { exact: true }).selectOption("false");
  await expect(page.getByText("No monitors match your filters.")).toBeVisible();
  expect(requests.some(({ query }) => query.get("isActive") === "false")).toBe(true);
});

test("shows the provenance of stored outcomes in the overview and monitor workspace", async ({ page }) => {
  const rows = [
    monitor("Sandbox", { status: "UP", statusSource: "SIMULATED" }),
    monitor("Legacy", { status: "UP" }),
    monitor("Malformed", { status: "DOWN" }),
    monitor("Verified", { status: "UP", statusSource: "LIVE" }),
    monitor("New configuration"),
  ];
  await fixture(page, rows, {
    async intercept({ path, method, query }, reply) {
      if (path !== "/api/monitors" || method !== "GET") return false;
      await reply(200, {
        success: true,
        data: rows.map((row) => row.name === "Legacy" ? { ...row, statusSource: undefined }
          : row.name === "Malformed" ? { ...row, statusSource: "unexpected" } : row),
        pagination: { page: 1, limit: Number(query.get("limit")), total: rows.length, totalPages: 1 },
      });
      return true;
    },
  });
  const assertLabels = async () => {
    for (const [name, label] of [
      ["Sandbox", "Up · Simulated"], ["Legacy", "Up · Unverified"],
      ["Malformed", "Down · Unverified"], ["Verified", "Up · Live"], ["New configuration", "Not checked"],
    ]) {
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row.getByText(label, { exact: true }).filter({ visible: true })).toBeVisible();
    }
  };
  await page.goto("/login");
  await login(page);
  await assertLabels();
  await navigateTo(page, "Monitors");
  await assertLabels();
});

test("creates, edits, toggles, confirms deletion, and refreshes the overview", async ({ page }) => {
  const requests = await fixture(page, []);
  await openMonitors(page);
  await createDraft(page, "Search API");
  await page.getByLabel("Interval (seconds)").fill("");
  await page.getByRole("button", { name: "Create monitor", exact: true }).click();
  await expect(page.getByLabel("Interval (seconds)")).toBeFocused();
  await expect(page.getByText("Enter a whole number from 60 to 3600 seconds.")).toBeVisible();
  expect(requests.some(({ method, path }) => method === "POST" && path === "/api/monitors")).toBe(false);
  await page.getByLabel("Interval (seconds)").fill("60");
  await page.getByLabel("Destination URL").fill("ftp://example.test/health");
  await page.getByRole("button", { name: "Create monitor", exact: true }).click();
  await expect(page.getByLabel("Destination URL")).toBeFocused();
  expect(requests.some(({ method, path }) => method === "POST" && path === "/api/monitors")).toBe(false);
  await page.getByLabel("Destination URL").fill(destination);
  await page.getByRole("button", { name: "Create monitor", exact: true }).click();
  const table = page.getByRole("table", { name: "Configured monitors" });
  await expect(table).toContainText("Search API");
  await expect(table).toContainText("Not checked");
  const create = requests.find(({ method, path }) => method === "POST" && path === "/api/monitors");
  expect(Object.keys(create?.body ?? {}).sort()).toEqual(Object.keys(defaults).sort());
  expect(await table.evaluate((element, url) => !element.textContent?.includes(url), destination)).toBe(true);
  await navigateTo(page, "Overview");
  await expect(page.getByRole("region", { name: "Configured monitors" })).toContainText("1");
  await expect(page.getByRole("region", { name: "Recent monitors" })).toContainText("Search API");
  await navigateTo(page, "Monitors");
  await rowAction(page, "Edit", "Search API");
  await expect(page.getByLabel("Destination URL").evaluate((input, url) =>
    (input as HTMLInputElement).value === url, destination)).resolves.toBe(true);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert")).toContainText("Make a change");
  expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
  await page.getByLabel("Name", { exact: true }).fill("Search service");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(table).toContainText("Search service");
  expect(requests.find(({ method }) => method === "PATCH")?.body).toEqual({ name: "Search service" });
  await rowAction(page, "Disable", "Search service");
  await expect(table).toContainText("Disabled");
  await rowAction(page, "Enable", "Search service");
  await expect(table).toContainText("Enabled");
  expect(requests.filter(({ method }) => method === "PATCH").slice(1).map(({ body }) => body))
    .toEqual([{ isActive: false }, { isActive: true }]);

  await rowAction(page, "Delete", "Search service");
  const dialog = page.getByRole("alertdialog", { name: "Delete Search service?" });
  await expect(dialog).toContainText("checks, and its incidents");
  await expect(dialog.getByRole("button", { name: "Disable instead" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Delete monitor", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Actions for Search service", { exact: true })).toBeFocused();
  expect(requests.some(({ method }) => method === "DELETE")).toBe(false);
  await rowAction(page, "Delete", "Search service");
  await dialog.getByRole("button", { name: "Delete monitor", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.getByText("No monitors configured.")).toBeVisible();
  await expect(page.getByText("Actions for Search service", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Monitors" })).toBeFocused();
  await navigateTo(page, "Overview");
  await expect(page.getByRole("region", { name: "Configured monitors" })).toContainText("0");
  await expect(page.getByRole("region", { name: "Recent monitors" })).toContainText("No monitors configured");
});

test("debounces search, combines filters and discards superseded results", async ({ page }) => {
  const start = Date.now();
  // Own every component timer from mount onward, including the initial empty search.
  await page.clock.install({ time: start });
  const slow = gate();
  const finished = gate();
  const requests = await fixture(page, [
    monitor("Alpha API", { status: "UP" }), monitor("Beta Worker", { isActive: false, status: "DOWN" }),
  ], { intercept: async ({ query, path }, reply) => {
    if (path !== "/api/monitors" || query.get("search") !== "Alpha") return false;
    await slow.promise;
    try {
      await reply(200, { success: true, data: [monitor("Outdated Alpha")],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1 } });
    } catch { /* Chromium can abort this intercepted read. */ }
    finally { finished.open(); }
    return true;
  } });
  await openMonitors(page);
  const search = page.getByLabel("Search by name");
  await expect(page.getByRole("table", { name: "Configured monitors" })).toContainText("Alpha API");
  // This advances the initial empty-search timer before Alpha is entered.
  await page.clock.pauseAt(start + 60_000);
  // Observe the actual debounce callback separately from React's render and the route handler.
  await search.evaluate((input: HTMLInputElement) => {
    const browser: Window = window;
    const schedule = browser.setTimeout;
    browser.setTimeout = (callback, milliseconds, ...args: unknown[]) => {
      if (milliseconds !== 300 || input.value !== "Alpha" || typeof callback !== "function") {
        return schedule.call(browser, callback, milliseconds, ...args);
      }
      browser.setTimeout = schedule;
      const scheduledAt = browser.performance.now();
      const timer = schedule.call(browser, (...callbackArgs: unknown[]) => {
        input.dataset.debounceElapsed = String(browser.performance.now() - scheduledAt);
        Reflect.apply(callback, browser, callbackArgs);
      }, milliseconds, ...args);
      input.dataset.debounceScheduled = "true";
      return timer;
    };
  });
  try {
    await search.fill("Alpha");
    await expect(search).toHaveAttribute("data-debounce-scheduled", "true");
    await page.clock.runFor(299);
    expect(await search.getAttribute("data-debounce-elapsed")).toBeNull();
    expect(requests.some(({ query }) => query.has("search"))).toBe(false);
    await page.clock.runFor(1);
    expect(await search.getAttribute("data-debounce-elapsed")).toBe("300");

    // Advance the fake clock only for the timer assertion. React can now commit while Alpha stays pending.
    await page.clock.resume();
    await expect.poll(() => requests.some(({ query }) => query.get("search") === "Alpha")).toBe(true);
    await expect(page.getByRole("region", { name: "Monitor list" }).getByText("Loading monitors…")).toBeVisible();
    await search.fill("Beta");
    await expect.poll(() => requests.some(({ query }) => query.get("search") === "Beta")).toBe(true);
    await page.getByLabel("Stored status", { exact: true }).selectOption("DOWN");
    await page.getByLabel("Activity", { exact: true }).selectOption("false");
    await expect.poll(() => requests.some(({ query }) => ["Beta", "DOWN", "false", "1"].every((value, index) =>
      query.get(["search", "status", "isActive", "page"][index]) === value))).toBe(true);
    await expect(page.getByRole("table", { name: "Configured monitors" })).toContainText("Beta Worker");
    slow.open();
    await finished.promise;
    await expect(page.getByText("Outdated Alpha")).toHaveCount(0);
    await page.getByLabel("Stored status", { exact: true }).selectOption("UP");
    await expect(page.getByText("No monitors match your filters.")).toBeVisible();
  } finally {
    slow.open();
  }
});

test("corrects the last page after deletion and retains active filters", async ({ page }) => {
  const rows = Array.from({ length: 11 }, (_, index) => monitor(`Worker ${index + 1}`, { isActive: false }));
  const requests = await fixture(page, rows);
  await openMonitors(page);
  await page.getByLabel("Activity", { exact: true }).selectOption("false");
  await expect(page.getByText("Page 1 of 2 · 11 monitors")).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText("Page 2 of 2 · 11 monitors")).toBeVisible();
  await rowAction(page, "Delete", "Worker 11");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete monitor", exact: true }).click();
  await expect(page.getByText("Page 1 of 1 · 10 monitors")).toBeVisible();
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await expect(page.getByLabel("Activity", { exact: true })).toHaveValue("false");
  const request = requests.filter(({ path, method }) => path === "/api/monitors" && method === "GET").at(-1);
  expect(request?.query.get("isActive")).toBe("false");
  expect(request?.query.get("page")).toBe("1");
});

test("maps server field errors, preserves drafts and treats missing details as unavailable", async ({ page }) => {
  const existing = monitor("Old service");
  await fixture(page, [existing], { intercept: async ({ method, path }, reply) => {
    if (method === "POST" && path === "/api/monitors") {
      await reply(400, { success: false, errors: [{ field: "timeout", message: "Invalid" }] });
      return true;
    }
    if (path === `/api/monitors/${existing.id}`) {
      await reply(404, { success: false });
      return true;
    }
    return false;
  } });
  await openMonitors(page);
  await createDraft(page, "Retained draft");
  await page.getByRole("button", { name: "Create monitor", exact: true }).click();
  const timeout = page.getByLabel("Timeout (milliseconds)");
  await expect(timeout).toBeFocused();
  await expect(timeout).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Retained draft");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await rowAction(page, "Edit", "Old service");
  await expect(page.getByRole("alert")).toContainText("This monitor is unavailable.");
});

test("blocks duplicate submits and reconciles an ambiguous creation before retry", async ({ page }) => {
  const release = gate();
  const rows: MonitorDetail[] = [];
  const requests = await fixture(page, rows, { intercept: async ({ method, path, body }, reply) => {
    if (method !== "POST" || path !== "/api/monitors") return false;
    await release.promise;
    rows.unshift(monitor(body?.name ?? "Created candidate", body));
    await reply(500, { success: false });
    return true;
  } });
  await openMonitors(page);
  await createDraft(page, "Created candidate");
  await page.getByRole("button", { name: "Create monitor", exact: true }).evaluate((element) => {
    const form = (element as HTMLButtonElement).form!;
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await expect.poll(() => requests.filter(({ method, path }) => method === "POST" && path === "/api/monitors").length).toBe(1);
  release.open();
  await expect(page.getByRole("alert")).toContainText("A lost response");
  await expect(page.getByRole("button", { name: "Create monitor", exact: true })).toBeDisabled();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Created candidate");
  await page.getByRole("button", { name: "Check server data" }).click();
  await expect(page.getByText("A monitor with a matching name exists.", { exact: false })).toBeVisible();
  await expect(page.getByRole("table")).toContainText("Created candidate");
  await expect(page.getByRole("button", { name: "Create monitor", exact: true })).toBeEnabled();
  expect(requests.filter(({ method, path }) => method === "POST" && path === "/api/monitors")).toHaveLength(1);
});

test("keeps a busy creation draft for a deliberate retry without treating it as committed", async ({ page }) => {
  let writes = 0;
  await fixture(page, [], {
    async intercept({ method, path }, reply) {
      if (method !== "POST" || path !== "/api/monitors" || ++writes > 1) return false;
      await reply(503, { success: false, code: "MONITOR_BUSY" });
      return true;
    },
  });
  await openMonitors(page);
  await createDraft(page, "Retried creation");
  const create = page.getByRole("button", { name: "Create monitor", exact: true });
  await create.click();
  await expect(page.getByRole("alert")).toHaveText("The change did not start. Try again shortly.");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Retried creation");
  await expect(page.getByRole("button", { name: "Check server data" })).toHaveCount(0);
  expect(writes).toBe(1);
  await create.click();
  await expect(page.getByText("Monitor created.", { exact: true })).toBeVisible();
  expect(writes).toBe(2);
});

test("retains an edit across known busy and unconfirmed writes without automatic retries", async ({ page }) => {
  const row = monitor("Search API");
  let writes = 0;
  await fixture(page, [row], {
    async intercept({ method }, reply) {
      if (method !== "PATCH") return false;
      writes++;
      if (writes > 2) return false;
      await reply(503, { success: false, code: writes === 1 ? "MONITOR_BUSY" : "MONITOR_WRITE_UNCONFIRMED" });
      return true;
    },
  });
  await openMonitors(page);
  await rowAction(page, "Edit", row.name);
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("Search API v2");
  const save = page.getByRole("button", { name: "Save changes", exact: true });
  await save.click();
  await expect(page.getByRole("alert")).toHaveText("The change did not start. Try again shortly.");
  await expect(name).toHaveValue("Search API v2");
  await expect(page.getByRole("button", { name: "Check server data" })).toHaveCount(0);
  expect(writes).toBe(1);
  await save.click();
  const reconcile = page.getByRole("button", { name: "Check server data" });
  await expect(reconcile).toBeVisible();
  expect(writes).toBe(2);
  await reconcile.click();
  await expect(name).toHaveValue("Search API v2");
  await expect(save).toBeEnabled();
  expect(writes).toBe(2);
  await save.click();
  await expect(page.getByText("Monitor updated.", { exact: true })).toBeVisible();
  expect(writes).toBe(3);
});

test("recovers from list errors and clears the session on a write 401", async ({ page }) => {
  let failed = false;
  await fixture(page, [monitor("Protected worker")], { intercept: async ({ method, path, query }, reply) => {
    if (method === "POST" && path === "/api/monitors") {
      await reply(401, { success: false });
      return true;
    }
    if (!failed && method === "GET" && path === "/api/monitors" && query.get("limit") === "10") {
      failed = true;
      await reply(500, { success: false });
      return true;
    }
    return false;
  } });
  await openMonitors(page);
  await expect(page.getByRole("alert")).toContainText("Could not load monitors");
  await page.getByRole("button", { name: "Retry monitor list" }).click();
  await expect(page.getByRole("table")).toContainText("Protected worker");
  await createDraft(page, "Private draft");
  await page.getByRole("button", { name: "Create monitor", exact: true }).click();
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await expect(page.getByRole("status")).toContainText("Your session ended");
  await expect(page.getByText("Protected worker")).toHaveCount(0);
  await expect(page.getByText("Private draft")).toHaveCount(0);
});

test("cancels a pending write on logout and rejects late responses from a previous session", async ({ page }) => {
  const release = gate();
  const finished = gate();
  const rows = [monitor("Previous session worker")];
  await fixture(page, rows, { intercept: async ({ method, path }, reply) => {
    if (method !== "POST" || path !== "/api/monitors") return false;
    await release.promise;
    try { await reply(401, { success: false }); }
    catch { /* Chromium can abort this intercepted write. */ }
    finally { finished.open(); }
    return true;
  } });
  await openMonitors(page);
  await expect(page.getByRole("table")).toContainText("Previous session worker");
  await createDraft(page, "Discarded draft");
  const [pending] = await Promise.all([
    page.waitForRequest((request) => request.url() === `${testApiOrigin}/api/monitors` && request.method() === "POST"),
    page.getByRole("button", { name: "Create monitor", exact: true }).click(),
  ]);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await expect.poll(() => pending.failure()?.errorText).toBe("net::ERR_ABORTED");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await expect(page.getByRole("table")).toHaveCount(0);
  rows.splice(0, rows.length, monitor("Current session worker"));
  await login(page);
  await navigateTo(page, "Monitors");
  release.open();
  await finished.promise;
  await expect(page.getByRole("table")).toContainText("Current session worker");
  await expect(page.getByText("Previous session worker")).toHaveCount(0);
  await expect(page.getByLabel("Destination URL")).toHaveCount(0);
});

test("cancels a pending write when the in-memory session expires", async ({ page }) => {
  const now = new Date("2026-12-22T10:00:00Z");
  const release = gate();
  await page.clock.install({ time: now });
  await fixture(page, [], {
    expiry: Math.floor(now.getTime() / 1000) + 120,
    intercept: async ({ method, path }, reply) => {
      if (method !== "POST" || path !== "/api/monitors") return false;
      await release.promise;
      try { await reply(201, { success: true, data: monitor("Expired session draft") }); }
      catch { /* The expired session cancelled this request. */ }
      return true;
    },
  });
  await openMonitors(page);
  await createDraft(page, "Expired session draft");
  const [pending] = await Promise.all([
    page.waitForRequest((request) => request.url() === `${testApiOrigin}/api/monitors` && request.method() === "POST"),
    page.getByRole("button", { name: "Create monitor", exact: true }).click(),
  ]);
  await page.clock.fastForward(121_000);
  await expect(page).toHaveURL(`${appOrigin}/login`);
  await expect(page.getByRole("status")).toContainText("Your session ended");
  await expect.poll(() => pending.failure()?.errorText).toBe("net::ERR_ABORTED");
  release.open();
  await expect(page.getByLabel("Destination URL")).toHaveCount(0);
});

test("cancels a pending mutation when leaving the workspace route", async ({ page }) => {
  const release = gate();
  const worker = monitor("Exit worker");
  await fixture(page, [worker], { intercept: async ({ method }, reply) => {
    if (method !== "PATCH") return false;
    await release.promise;
    try { await reply(200, { success: true, data: { ...worker, isActive: false } }); }
    catch { /* Leaving the workspace cancelled this request. */ }
    return true;
  } });
  await openMonitors(page);
  await expect(page.getByRole("table")).toContainText("Exit worker");
  const [request] = await Promise.all([
    page.waitForRequest((candidate) => candidate.method() === "PATCH" && candidate.url().endsWith(worker.id)),
    rowAction(page, "Disable", "Exit worker"),
  ]);
  await navigateTo(page, "Overview");
  await expect.poll(() => request.failure()?.errorText).toBe("net::ERR_ABORTED");
  release.open();
  await navigateTo(page, "Monitors");
  await expect(page.getByRole("table")).toContainText("Enabled");
  await expect(page.getByText("Monitor disabled.", { exact: true })).toHaveCount(0);
});

test("reflows the workspace and overview at all approved widths", async ({ page }) => {
  await fixture(page, [monitor("A monitor with a long name that needs room to wrap")]);
  await openMonitors(page);
  const widths = [320, 390, 768, 960, 1280, 1440];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 850 });
    await expect(page.getByRole("table", { name: "Configured monitors" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await navigateTo(page, "Overview");
  for (const [index, width] of widths.entries()) {
    await page.setViewportSize({ width, height: 850 });
    const columns = await page.getByRole("region", { name: "Overview metrics" })
      .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
    expect(columns).toBe([1, 1, 2, 2, 3, 3][index]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(await page.evaluate(() => !Array.from(document.scripts).some(({ src }) =>
    src.includes("/@vite/") || src.includes("devtools")))).toBe(true);
});

test("toggles password visibility using the keyboard in both authentication forms", async ({ page }) => {
  for (const route of ["/login", "/register"]) {
    await page.goto(route);
    const input = page.getByLabel("Password", { exact: true });
    const toggle = page.getByRole("button", { name: "Show password", exact: true });
    await expect(input).toHaveAttribute("type", "password");
    await input.fill(password);
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(input).toHaveAttribute("type", "text");
    expect((await input.inputValue()) === password).toBe(true);
    await page.keyboard.press("Space");
    await expect(input).toHaveAttribute("type", "password");
  }
});
