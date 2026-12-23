import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import jwt from "jsonwebtoken";

import app from "../src/app";
import prisma from "../src/config/database";
import { env } from "../src/config/env";
import { accountLookup } from "../src/services/auth.service";

const runId = randomUUID();
const ownerEmail = `monitor-owner-${runId}@example.test`;
const otherEmail = `monitor-other-${runId}@example.test`;
const registrationEmail = `monitor-registration-${runId}@example.test`;
const deletedEmail = `monitor-deleted-${runId}@example.test`;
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

function assertNoStore(response: Response): void {
  assert.equal(response.headers.get("cache-control"), "no-store");
}

async function expectError(response: Response, status: number, message: string) {
  assert.equal(response.status, status);
  assertNoStore(response);
  assert.deepEqual(await response.json(), { success: false, message });
}

function profileRequest(token: string) {
  return request("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } });
}

async function monitorRequest(path = "", options: {
  method?: string;
  token?: string;
  body?: Record<string, unknown>;
} = {}) {
  const { method = "GET", token, body } = options;
  const headers = new Headers();
  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await request(`${endpoint}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assertNoStore(response);
  return response;
}

async function registerAndLogin(email: string): Promise<Account> {
  const headers = { "Content-Type": "application/json" };
  const registration = await request("/api/auth/register", {
    method: "POST", headers, body: JSON.stringify({ name: "Monitor Test", email, password }),
  });
  assert.equal(registration.status, 201);
  assertNoStore(registration);
  const { data: user } = await registration.json();
  assert.equal(typeof user.id, "string");
  assert.deepEqual(Object.keys(user).sort(), ["createdAt", "email", "id", "name"]);

  const login = await request("/api/auth/login", {
    method: "POST", headers, body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  assertNoStore(login);
  const { data } = await login.json();
  assert.equal(typeof data.accessToken, "string");
  assert.equal(data.tokenType, "Bearer");
  assert.deepEqual(data.user, user);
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
        await fixture(() => prisma.user.deleteMany({
          where: { email: { in: [ownerEmail, otherEmail, registrationEmail, deletedEmail] } },
        }));
      }
    } finally {
      await prisma.$disconnect();
    }
  }
});

test("existing health, database health and JWT profile routes respond", async () => {
  for (const path of ["/api/health", "/api/health/database"]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), null);
    assert.equal((await response.json()).status, "UP");
  }

  const profile = await profileRequest(owner.token);
  assert.equal(profile.status, 200);
  assertNoStore(profile);
});

test("registration and login preserve the public user and token response contracts", async () => {
  const account = await registerAndLogin(registrationEmail);
  const profile = await profileRequest(account.token);
  assert.equal(profile.status, 200);
  assertNoStore(profile);
  const { data } = await profile.json();
  assert.equal(data.id, account.id);
  assert.equal(data.email, registrationEmail);
  assert.deepEqual(Object.keys(data).sort(), ["createdAt", "email", "id", "name"]);
});

test("rejects invalid auth headers and claims before either account lookup", async (t) => {
  const idLookup = t.mock.method(accountLookup, "findId");
  const profileLookup = t.mock.method(accountLookup, "findProfile");
  t.after(() => { idLookup.mock.restore(); profileLookup.mock.restore(); });

  const claims = { sub: owner.id, iss: "api-monitoring-platform", aud: "api-monitoring-users" };
  const exp = Math.floor(Date.now() / 1000) + 60;
  const signed = (payload: jwt.JwtPayload, secret: jwt.Secret = env.JWT_SECRET) =>
    jwt.sign(payload, secret, { algorithm: "HS256" });
  const invalidTokens = [
    "malformed-token",
    signed({ ...claims, exp }, randomBytes(48)),
    signed({ ...claims, exp: exp - 120 }),
    signed(claims),
    signed({ ...claims, exp, sub: "invalid-uuid" }),
    signed({ ...claims, exp, iss: "wrong-issuer" }),
    signed({ ...claims, exp, aud: "wrong-audience" }),
  ];

  for (const path of ["/api/auth/me", endpoint]) {
    await expectError(await request(path), 401, "Authentication required");
    await expectError(await request(path, { headers: { Authorization: "Basic invalid" } }),
      401, "Invalid authorization header");
    for (const token of invalidTokens) {
      await expectError(await request(path, { headers: { Authorization: `Bearer ${token}` } }),
        401, "Invalid or expired access token");
    }
  }
  assert.equal(idLookup.mock.callCount(), 0);
  assert.equal(profileLookup.mock.callCount(), 0);
});

test("uses only one endpoint-specific account lookup per valid protected request", async (t) => {
  const idLookup = t.mock.method(accountLookup, "findId");
  const profileLookup = t.mock.method(accountLookup, "findProfile");
  t.after(() => { idLookup.mock.restore(); profileLookup.mock.restore(); });

  const profile = await profileRequest(owner.token);
  assert.equal(profile.status, 200);
  assertNoStore(profile);
  assert.equal((await profile.json()).data.id, owner.id);
  assert.equal(profileLookup.mock.callCount(), 1);
  assert.equal(idLookup.mock.callCount(), 0);

  const list = await monitorRequest("", { token: owner.token });
  assert.equal(list.status, 200);
  assert.equal(idLookup.mock.callCount(), 1);
  assert.equal(profileLookup.mock.callCount(), 1);
});

test("rejects the deleted account's previously valid token on the profile and all monitor operations", async () => {
  const deleted = await registerAndLogin(deletedEmail);
  const { id } = await fixture(() => prisma.monitor.create({ data: {
    userId: deleted.id, name: "Deleted account fixture", url: localMonitorUrl,
  } }));
  assert.equal((await profileRequest(deleted.token)).status, 200);
  assert.equal((await monitorRequest(`/${id}`, { token: deleted.token })).status, 200);
  await fixture(() => prisma.user.delete({ where: { id: deleted.id } }));

  const unavailable = "User account unavailable";
  await expectError(await profileRequest(deleted.token), 401, unavailable);
  await expectError(await monitorRequest("", { token: deleted.token }), 401, unavailable);
  await expectError(await monitorRequest("", {
    method: "POST", token: deleted.token, body: { name: "Rejected test", url: localMonitorUrl },
  }), 401, unavailable);
  await expectError(await monitorRequest(`/${id}`, { token: deleted.token }), 401, unavailable);
  await expectError(await monitorRequest(`/${id}`, {
    method: "PATCH", token: deleted.token, body: { isActive: false },
  }), 401, unavailable);
  await expectError(await monitorRequest(`/${id}`, { method: "DELETE", token: deleted.token }),
    401, unavailable);
});

test("fails closed with sanitized 500s for account lookup failures", async (t) => {
  const fail = async () => { throw new Error("Fixture-only database diagnostic"); };
  const idLookup = t.mock.method(accountLookup, "findId", fail);
  const profileLookup = t.mock.method(accountLookup, "findProfile", fail);
  try {
    await expectError(await profileRequest(owner.token), 500, "Internal server error");
    await expectError(await monitorRequest("", { token: owner.token }), 500, "Internal server error");
    assert.equal(profileLookup.mock.callCount(), 1);
    assert.equal(idLookup.mock.callCount(), 1);
  } finally {
    idLookup.mock.restore();
    profileLookup.mock.restore();
  }

  assert.equal((await profileRequest(owner.token)).status, 200);
});

test("sets no-store before CORS, authentication JSON parsing and validation", async () => {
  const preflight = await request("/api/auth/login", {
    method: "OPTIONS",
    headers: {
      Origin: "http://127.0.0.1:3000",
      "Access-Control-Request-Method": "POST",
    },
  });
  assert.equal(preflight.status, 204);
  assertNoStore(preflight);

  const headers = { "Content-Type": "application/json" };
  await expectError(await request("/api/auth/login", { method: "POST", headers, body: "{" }),
    400, "Invalid request");
  await expectError(await request("/api/auth/login", { method: "POST", headers, body: "{}" }),
    400, "Invalid login data");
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
  assertNoStore(malformed);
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
    { statusSource: "SIMULATED" }, { source: "LIVE" },
    { createdAt: new Date().toISOString() }, { updatedAt: new Date().toISOString() }, { extra: true }];
  for (const body of changes) {
    assert.equal((await monitorRequest(`/${newestId}`, { method: "PATCH", token: owner.token, body })).status, 400);
  }
});

test("returns read-only provenance on create, patch, detail and list", async () => {
  const create = (body: Record<string, unknown>) => monitorRequest("", { method: "POST", token: owner.token, body });
  for (const protectedField of [{ statusSource: "LIVE" }, { source: "SIMULATED" }]) {
    const rejected = await create({ name: "Provenance fixture", url: localMonitorUrl, ...protectedField });
    assert.equal(rejected.status, 400);
    assertNoStore(rejected);
  }
  const created = await create({ name: "Provenance fixture", url: localMonitorUrl });
  assert.equal(created.status, 201);
  assertNoStore(created);
  const { data } = await created.json();
  assert.equal(data.statusSource, "UNKNOWN");
  await prisma.monitor.update({ where: { id: data.id }, data: { status: "DOWN", statusSource: "SIMULATED" } });
  for (const response of [
    await monitorRequest(`/${data.id}`, { token: owner.token }),
    await monitorRequest(`/${data.id}`, { method: "PATCH", token: owner.token, body: { interval: 120 } }),
  ]) {
    assert.equal(response.status, 200);
    assertNoStore(response);
    assert.equal((await response.json()).data.statusSource, "SIMULATED");
  }
  const list = await monitorRequest("?search=Provenance+fixture", { token: owner.token });
  assert.equal(list.status, 200);
  assertNoStore(list);
  assert.equal((await list.json()).data[0].statusSource, "SIMULATED");
  await expectError(await monitorRequest(`/${data.id}`, { token: other.token }), 404, "Monitor unavailable");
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

test("preserves no-store on login rate-limit responses", async () => {
  const headers = { "Content-Type": "application/json" };
  for (let attempt = 0; attempt <= 10; attempt++) {
    const response = await request("/api/auth/login", { method: "POST", headers, body: "{}" });
    if (response.status === 429) {
      await expectError(response, 429, "Too many login attempts. Try again later.");
      return;
    }
    await expectError(response, 400, "Invalid login data");
  }
  assert.fail("Login did not reach its configured rate limit");
});
