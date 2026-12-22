import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, test } from "node:test";

import app from "../src/app";
import prisma from "../src/config/database";

const runId = randomUUID();
const ownerEmail = `monitor-owner-${runId}@example.test`;
const otherEmail = `monitor-other-${runId}@example.test`;
const password = randomUUID();
const endpoint = "/api/monitors";
const localMonitorUrl = "http://127.0.0.1:5000/api/health";
const missingId = randomUUID();

type Account = { id: string; token: string };
let owner: Account;
let other: Account;
let newestId: string;
let olderId: string;
let sameTimeId: string;
let server: Server | undefined;
let origin: string;
let cleanupFixtures = false;

function request(path: string, init?: RequestInit) {
  // Requests go to the application only. Monitor URLs are request data.
  return fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10000), ...init });
}

function monitorRequest(path = "", options: {
  method?: string;
  token?: string;
  body?: Record<string, unknown>;
} = {}) {
  const { method = "GET", token, body } = options;
  const headers = new Headers();
  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return request(`${endpoint}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function registerAndLogin(email: string): Promise<Account> {
  const headers = { "Content-Type": "application/json" };
  const registration = await request("/api/auth/register", {
    method: "POST", headers, body: JSON.stringify({ name: "Monitor Test", email, password }),
  });
  assert.equal(registration.status, 201);
  const { data: user } = await registration.json();
  assert.equal(typeof user.id, "string");

  const login = await request("/api/auth/login", {
    method: "POST", headers, body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  const { data } = await login.json();
  assert.equal(typeof data.accessToken, "string");
  return { id: user.id, token: data.accessToken };
}

async function fixture<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    throw new Error("Test database operation failed. Check the local connection and migration status.");
  }
}

before(async () => {
  let databaseUrl: URL;
  try {
    databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    throw new Error("Set DATABASE_URL to a local PostgreSQL database before running integration tests.");
  }
  if (!["postgres:", "postgresql:"].includes(databaseUrl.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(databaseUrl.hostname) ||
      databaseUrl.searchParams.has("host") || databaseUrl.searchParams.has("hostaddr")) {
    throw new Error("Integration tests require a loopback PostgreSQL connection.");
  }

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;

  await fixture(() => prisma.$connect());
  cleanupFixtures = true;
  owner = await registerAndLogin(ownerEmail);
  other = await registerAndLogin(otherEmail);

  const older = new Date("2025-01-01T00:00:00Z");
  const newer = new Date("2025-02-01T00:00:00Z");
  // The explicit order is local to this fixture and does not rely on insertion order.
  const tiedIds = [randomUUID(), randomUUID()].sort();
  const created = await fixture(() => prisma.$transaction([
    prisma.monitor.create({ data: { userId: owner.id, name: "Ops Legacy", url: localMonitorUrl,
      status: "DOWN", isActive: false, createdAt: older } }),
    prisma.monitor.create({ data: { id: tiedIds[0], userId: owner.id, name: "Ops Live", url: localMonitorUrl,
      status: "UP", createdAt: newer } }),
    prisma.monitor.create({ data: { id: tiedIds[1], userId: owner.id, name: "Ops %_ literal", url: localMonitorUrl,
      createdAt: newer } }),
    prisma.monitor.create({ data: { userId: other.id, name: "Ops Foreign", url: localMonitorUrl,
      status: "DOWN", isActive: false, createdAt: newer } }),
  ]));
  [olderId, sameTimeId, newestId] = created.map(({ id }) => id);
});

after(async () => {
  try {
    const listeningServer = server;
    if (listeningServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        listeningServer.close((error) => error ? reject(error) : resolve());
      });
    }
  } finally {
    try {
      if (cleanupFixtures) {
        await fixture(() => prisma.user.deleteMany({ where: { email: { in: [ownerEmail, otherEmail] } } }));
      }
    } finally {
      await prisma.$disconnect();
    }
  }
});

test("existing health, database health and JWT profile routes respond", async () => {
  for (const path of ["/api/health", "/api/health/database", "/api/auth/me"]) {
    const response = await request(path, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(response.status, 200);
  }
});

test("all monitor routes require authentication", async () => {
  const checks = [["GET", ""], ["POST", ""], ["GET", `/${newestId}`],
    ["PATCH", `/${newestId}`], ["DELETE", `/${newestId}`]];
  for (const [method, path] of checks) {
    assert.equal((await monitorRequest(path, { method })).status, 401);
  }
  assert.equal((await monitorRequest("", { token: "invalid" })).status, 401);
});

test("creates an owned PENDING monitor with defaults and retrieves it", async () => {
  const response = await monitorRequest("", {
    method: "POST", token: other.token, body: { name: "  Local check  ", url: localMonitorUrl },
  });
  assert.equal(response.status, 201);
  const { success, data } = await response.json();
  assert.equal(success, true);
  const { id, userId, name, url, method, interval, timeout, expectedStatus, isActive, status } = data;
  assert.deepEqual({ userId, name, url, method, interval, timeout, expectedStatus, isActive, status }, {
    userId: other.id, name: "Local check", url: localMonitorUrl, method: "GET", interval: 60,
    timeout: 5000, expectedStatus: 200, isActive: true, status: "PENDING",
  });
  const retrieved = await monitorRequest(`/${id}`, { token: other.token });
  assert.equal(retrieved.status, 200);
  assert.deepEqual((await retrieved.json()).data, data);
});

test("rejects invalid configurations and malformed JSON", async () => {
  const valid = { name: "Valid Monitor", url: localMonitorUrl };
  const invalid = [
    { name: " a " }, { name: "x".repeat(101) }, { name: "Null\0name" }, { url: "not a url" },
    { url: "ftp://localhost/resource" }, { url: "http://user@localhost/" },
    { url: `${localMonitorUrl}/${"x".repeat(2048)}` }, { method: "POST" },
    { interval: 59 }, { interval: 3601 }, { timeout: 999 }, { timeout: 30001 },
    { expectedStatus: 199 }, { expectedStatus: 600 }, { isActive: "false" },
    { interval: 60.5 }, { timeout: "1000" }, { userId: owner.id }, { status: "UP" },
  ];
  for (const body of invalid) {
    const response = await monitorRequest("", { method: "POST", token: owner.token, body: { ...valid, ...body } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).success, false);
  }
  const malformed = await request(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { success: false, message: "Invalid request" });
});

test("rejects invalid IDs and list queries", async () => {
  for (const method of ["GET", "PATCH", "DELETE"]) {
    assert.equal((await monitorRequest("/invalid-id", { method, token: owner.token, body:
      method === "PATCH" ? { isActive: false } : undefined })).status, 400);
  }
  for (const query of ["page=0", "page=1.5", "page=9007199254740992", "limit=101", "limit=0",
    "isActive=False", "isActive=true&isActive=false", "status=up", "search=%00", "search=" + "x".repeat(101),
    `userId=${other.id}`]) {
    assert.equal((await monitorRequest(`?${query}`, { token: owner.token })).status, 400);
  }
});

test("paginates only owned monitors with stable createdAt and ID ordering", async () => {
  const first = await monitorRequest("?limit=2", { token: owner.token });
  assert.equal(first.status, 200);
  const { data, pagination } = await first.json();
  assert.deepEqual(data.map(({ id }: { id: string }) => id), [newestId, sameTimeId]);
  assert.deepEqual(pagination, { page: 1, limit: 2, total: 3, totalPages: 2 });

  const second = await monitorRequest("?limit=2&page=2", { token: owner.token });
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json()).data.map(({ id }: { id: string }) => id), [olderId]);

  const beyond = await monitorRequest("?page=9007199254740991", { token: owner.token });
  assert.equal(beyond.status, 200);
  assert.deepEqual(await beyond.json(), { success: true, data: [], pagination: {
    page: Number.MAX_SAFE_INTEGER, limit: 10, total: 3, totalPages: 1,
  } });
});

test("searches case-insensitively and filters status and explicit booleans", async () => {
  const searches = [
    ["search=%20oPs%20", [newestId, sameTimeId, olderId]],
    ["search=%25_", [newestId]],
    ["status=UP", [sameTimeId]],
    ["isActive=false", [olderId]],
    ["isActive=true", [newestId, sameTimeId]],
    ["search=legacy&status=DOWN&isActive=false", [olderId]],
    ["status=UP&isActive=false", []],
  ] as const;
  for (const [query, ids] of searches) {
    const response = await monitorRequest(`?${query}`, { token: owner.token });
    assert.equal(response.status, 200);
    const { data, pagination } = await response.json();
    assert.deepEqual(data.map(({ id }: { id: string }) => id), ids);
    assert.equal(pagination.total, ids.length);
    assert.equal(pagination.totalPages, ids.length ? 1 : 0);
  }
});

test("patches only supplied fields and resets status only when a check setting changes", async () => {
  const { id } = await fixture(() => prisma.monitor.create({ data: {
    userId: other.id, name: "Patch fixture", url: localMonitorUrl, status: "UP",
  } }));
  const patch = (body: Record<string, unknown>) => monitorRequest(`/${id}`, {
    method: "PATCH", token: other.token, body,
  });
  let response = await patch({ name: " Renamed ", interval: 90, isActive: false, method: "GET" });
  assert.equal(response.status, 200);
  let { data } = await response.json();
  assert.equal(data.status, "UP");
  assert.equal(data.name, "Renamed");
  assert.equal(data.interval, 90);
  assert.equal(data.isActive, false);
  assert.equal(data.url, localMonitorUrl);

  for (const change of [{ url: `${localMonitorUrl}?local=test` }, { method: "HEAD" },
    { timeout: 6000 }, { expectedStatus: 204 }]) {
    await fixture(() => prisma.monitor.update({ where: { id, userId: other.id }, data: { status: "UP" } }));
    response = await patch(change);
    assert.equal(response.status, 200);
    ({ data } = await response.json());
    assert.equal(data.status, "PENDING");
    for (const [key, value] of Object.entries(change)) assert.equal(data[key], value);
  }
  response = await patch({ isActive: true });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.isActive, true);
});

test("rejects empty patches and protected fields", async () => {
  const changes = [{}, { id: missingId }, { userId: other.id }, { status: "DOWN" },
    { createdAt: new Date().toISOString() }, { updatedAt: new Date().toISOString() }, { extra: true }];
  for (const body of changes) {
    assert.equal((await monitorRequest(`/${newestId}`, { method: "PATCH", token: owner.token, body })).status, 400);
  }
});

test("preserves distinct edits from concurrent owner patches", async () => {
  const { id } = await fixture(() => prisma.monitor.create({ data: {
    userId: other.id, name: "Concurrent fixture", url: localMonitorUrl, status: "UP",
  } }));
  const edits = [{ method: "HEAD" }, { isActive: false }];
  const responses = await Promise.all(edits.map((body) => monitorRequest(`/${id}`, {
    method: "PATCH", token: other.token, body,
  })));
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);

  const response = await monitorRequest(`/${id}`, { token: other.token });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.method, "HEAD");
  assert.equal(data.isActive, false);
  assert.equal(data.status, "PENDING");
});

test("returns the same result for missing monitors and cross-user read, update and delete", async () => {
  for (const id of [newestId, missingId]) {
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const response = await monitorRequest(`/${id}`, { method, token: other.token,
        body: method === "PATCH" ? { name: "Denied change" } : undefined });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { success: false, message: "Monitor unavailable" });
    }
  }
  const response = await monitorRequest(`/${newestId}`, { token: owner.token });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.name, "Ops %_ literal");
});

test("deletes an owned monitor with 204 and cascades to checks and incidents", async () => {
  const { id } = await fixture(() => prisma.monitor.create({ data: {
    userId: other.id, name: "Delete fixture", url: localMonitorUrl,
    checks: { create: { status: "UP" } }, incidents: { create: { title: "Test incident" } },
  } }));
  const response = await monitorRequest(`/${id}`, { method: "DELETE", token: other.token });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.equal((await monitorRequest(`/${id}`, { token: other.token })).status, 404);
  const remaining = await fixture(() => prisma.$transaction([
    prisma.monitorCheck.count({ where: { monitorId: id } }),
    prisma.incident.count({ where: { monitorId: id } }),
  ]));
  assert.deepEqual(remaining, [0, 0]);
});
