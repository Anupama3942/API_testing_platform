import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import { CheckSource, CheckStatus } from "@prisma/client";
import jwt from "jsonwebtoken";

import app from "../src/app";
import prisma from "../src/config/database";
import { env } from "../src/config/env";
import { monitorChanges, MonitorWriteError } from "../src/monitoring/monitor-changes";
import {
  getAnalyticsOverview,
  getMonitorAnalytics,
  getMonitorChecks,
} from "../src/services/analytics.service";
import { generateAccessToken } from "../src/utils/jwt";

const runId = randomUUID();
const password = randomUUID();
const secretUrl = "https://private-monitor.example.test/internal?token=should-never-appear";
const missingId = randomUUID();

type Account = { id: string; token: string };
let owner: Account;
let other: Account;
let emptyOwner: Account;
let deletedToken: string;
let server: Server | undefined;
let origin: string;
const createdUserIds: string[] = [];

function request(path: string, token?: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000), ...init, headers });
}

function assertNoStore(response: Response): void {
  assert.equal(response.headers.get("cache-control"), "no-store");
}

function assertNoLeakage(payload: unknown, rawText: string): void {
  assert.equal(rawText.includes(secretUrl), false);
  assert.equal(rawText.includes("private-monitor.example.test"), false);
  assert.equal(rawText.includes("should-never-appear"), false);
  assert.equal(rawText.includes('"isVerified"'), false);
  assert.equal(rawText.includes('"url"'), false);
  assert.equal(rawText.includes('"errorMessage"'), false);
  assert.equal(typeof payload, "object");
}

async function registerAndLogin(label: string): Promise<Account> {
  const email = `analytics-${label}-${runId}@example.test`;
  const headers = { "Content-Type": "application/json" };
  const registration = await request("/api/auth/register", undefined, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Analytics ${label}`, email, password }),
  });
  assert.equal(registration.status, 201);
  assertNoStore(registration);
  const { data: user } = await registration.json();
  createdUserIds.push(user.id);

  const login = await request("/api/auth/login", undefined, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  assertNoStore(login);
  const { data } = await login.json();
  return { id: user.id, token: data.accessToken };
}

// Create extra isolated accounts directly so HTTP setup stays under registerLimiter (5/hour).
async function createDirectAccount(label: string): Promise<Account> {
  const user = await prisma.user.create({
    data: {
      name: `Analytics ${label}`,
      email: `analytics-${label}-${runId}@example.test`,
      passwordHash: "fixture-only",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  return { id: user.id, token: generateAccessToken(user.id) };
}

async function createMonitor(account: Account, name: string, isActive = true): Promise<string> {
  const response = await request("/api/monitors", account.token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      url: secretUrl,
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive,
    }),
  });
  assert.equal(response.status, 201);
  assertNoStore(response);
  const { data } = await response.json();
  return data.id;
}

before(async () => {
  let databaseUrl: URL;
  try {
    databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    throw new Error("Set DATABASE_URL to a local disposable PostgreSQL database.");
  }
  if (
    !["postgres:", "postgresql:"].includes(databaseUrl.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(databaseUrl.hostname) ||
    databaseUrl.searchParams.has("host") ||
    databaseUrl.searchParams.has("hostaddr")
  ) {
    throw new Error("Analytics integration tests require a loopback PostgreSQL connection.");
  }

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;

  await prisma.$connect();
  owner = await registerAndLogin("owner");
  other = await registerAndLogin("other");
  emptyOwner = await registerAndLogin("empty");

  const deleted = await registerAndLogin("deleted");
  deletedToken = deleted.token;
  await prisma.user.delete({ where: { id: deleted.id } });
  const deletedIdx = createdUserIds.indexOf(deleted.id);
  if (deletedIdx >= 0) createdUserIds.splice(deletedIdx, 1);
});

after(async () => {
  try {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
    }
    await prisma.$disconnect();
  }
});

test("analytics endpoints enforce authentication, deleted-account rejection, and no-store headers", async () => {
  const monitorId = await createMonitor(owner, "Auth Guard Monitor");
  const badToken = jwt.sign(
    { sub: owner.id },
    "wrong-secret-material-that-is-deliberately-at-least-64-characters-long-123456",
    { algorithm: "HS256", issuer: "api-monitoring-platform", audience: "api-monitoring-users", expiresIn: "15m" },
  );
  const paths = [
    `/api/monitors/${monitorId}/checks`,
    `/api/monitors/${monitorId}/analytics`,
    "/api/analytics/overview",
  ];

  for (const path of paths) {
    const missing = await request(path);
    assert.equal(missing.status, 401);
    assertNoStore(missing);
    assert.deepEqual(await missing.json(), { success: false, message: "Authentication required" });

    const invalid = await request(path, badToken);
    assert.equal(invalid.status, 401);
    assertNoStore(invalid);
    assert.deepEqual(await invalid.json(), { success: false, message: "Invalid or expired access token" });

    const removed = await request(path, deletedToken);
    assert.equal(removed.status, 401);
    assertNoStore(removed);
    assert.deepEqual(await removed.json(), { success: false, message: "User account unavailable" });
  }

  // Ensure a valid token forged for another signing key still fails; valid owner works.
  assert.ok(env.JWT_SECRET.length >= 64);
  const ok = await request(`/api/monitors/${monitorId}/analytics`, owner.token);
  assert.equal(ok.status, 200);
  assertNoStore(ok);
});

test("analytics endpoints enforce tenant isolation with indistinguishable 404 responses", async () => {
  const ownersMonitorId = await createMonitor(owner, "Owner Private Monitor");
  const othersMonitorId = await createMonitor(other, "Other Private Monitor");
  const recent = new Date(Date.now() - 10 * 60 * 1000);

  await prisma.monitorCheck.createMany({
    data: [
      { monitorId: ownersMonitorId, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 100, checkedAt: recent },
      { monitorId: othersMonitorId, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: 503, responseTime: 900, errorMessage: "UNEXPECTED_STATUS", checkedAt: recent },
    ],
  });

  for (const suffix of ["checks", "analytics"]) {
    const nonOwned = await request(`/api/monitors/${ownersMonitorId}/${suffix}`, other.token);
    const missing = await request(`/api/monitors/${missingId}/${suffix}`, other.token);
    assert.equal(nonOwned.status, 404);
    assert.equal(missing.status, 404);
    assertNoStore(nonOwned);
    assertNoStore(missing);
    assert.deepEqual(await nonOwned.json(), { success: false, message: "Monitor unavailable" });
    assert.deepEqual(await missing.json(), { success: false, message: "Monitor unavailable" });
  }

  const otherOverviewRes = await request("/api/analytics/overview", other.token);
  assert.equal(otherOverviewRes.status, 200);
  assertNoStore(otherOverviewRes);
  const raw = await otherOverviewRes.text();
  const otherOverview = JSON.parse(raw);
  assertNoLeakage(otherOverview, raw);
  assert.equal(otherOverview.data.monitorCounts.total, 1);
  assert.equal(otherOverview.data.summary.totalChecks, 1);
  assert.equal(otherOverview.data.summary.downChecks, 1);
  assert.equal(otherOverview.data.summary.observedSuccessRate, 0);
  assert.deepEqual(otherOverview.data.monitors.map((m: { id: string }) => m.id), [othersMonitorId]);
});

test("analytics endpoints reject malformed query parameters, unbounded offsets, and mixed sources", async () => {
  const monitorId = await createMonitor(owner, "Validation Monitor");
  const badPaths = [
    "/api/monitors/not-a-uuid/checks",
    "/api/monitors/not-a-uuid/analytics",
    `/api/monitors/${monitorId}/checks?source=ALL`,
    `/api/monitors/${monitorId}/checks?source=LIVE&source=SIMULATED`,
    `/api/monitors/${monitorId}/checks?page=102&limit=100`,
    `/api/monitors/${monitorId}/checks?userId=${owner.id}`,
    `/api/monitors/${monitorId}/analytics?source=ALL`,
    `/api/monitors/${monitorId}/analytics?range=90d`,
    `/api/analytics/overview?page=22&limit=50`,
    `/api/analytics/overview?limit=51`,
    `/api/analytics/overview?status=UP`,
    `/api/analytics/overview?userId=${other.id}`,
    `/api/analytics/overview?page[a]=1`,
    `/api/monitors/${monitorId}/checks?source[0]=LIVE`,
  ];

  for (const path of badPaths) {
    const res = await request(path, owner.token);
    assert.equal(res.status, 400, `Expected 400 for ${path}`);
    assertNoStore(res);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.message, "Validation failed");
  }
});

test("provenance separation defaults to LIVE, isolates SIMULATED/UNKNOWN, and masks legacy diagnostics", async () => {
  const simOnlyId = await createMonitor(owner, "Simulated Only Monitor");
  const mixedId = await createMonitor(owner, "Mixed Provenance Monitor");
  const recent = new Date(Date.now() - 5 * 60 * 1000);

  await prisma.monitorCheck.createMany({
    data: [
      { monitorId: simOnlyId, status: CheckStatus.UP, source: CheckSource.SIMULATED, statusCode: 200, responseTime: 15, checkedAt: recent },
      { monitorId: simOnlyId, status: CheckStatus.UP, source: CheckSource.SIMULATED, statusCode: 200, responseTime: 25, checkedAt: recent },
      { monitorId: simOnlyId, status: CheckStatus.DOWN, source: CheckSource.UNKNOWN, errorMessage: `connect ECONNREFUSED ${secretUrl}`, checkedAt: recent },
      { monitorId: simOnlyId, status: CheckStatus.DOWN, source: CheckSource.UNKNOWN, errorMessage: "", checkedAt: new Date(recent.getTime() - 1000) },
      { monitorId: mixedId, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 40, checkedAt: recent },
      { monitorId: mixedId, status: CheckStatus.DOWN, source: CheckSource.SIMULATED, statusCode: 500, responseTime: 999, errorMessage: "UNEXPECTED_STATUS", checkedAt: recent },
      { monitorId: mixedId, status: CheckStatus.DOWN, source: CheckSource.UNKNOWN, statusCode: 502, responseTime: 888, errorMessage: "legacy raw failure", checkedAt: recent },
    ],
  });

  // Default (omitted source) on simulated-only monitor must return empty LIVE data, never simulated uptime.
  const simLiveRes = await request(`/api/monitors/${simOnlyId}/analytics`, owner.token);
  assert.equal(simLiveRes.status, 200);
  const simLiveText = await simLiveRes.text();
  const simLive = JSON.parse(simLiveText);
  assertNoLeakage(simLive, simLiveText);
  assert.equal(simLive.data.provenance.source, "LIVE");
  assert.equal(simLive.data.provenance.provenanceClass, "LIVE_RECORDED");
  assert.equal(simLive.data.provenance.attestationStatus, "UNATTESTED");
  assert.equal(simLive.data.hasData, false);
  assert.equal(simLive.data.summary.totalChecks, 0);
  assert.equal(simLive.data.summary.observedSuccessRate, null);
  assert.equal(simLive.data.summary.latency.avgMs, null);
  assert.deepEqual(simLive.data.provenanceCounts, { LIVE: 0, SIMULATED: 2, UNKNOWN: 2 });

  // Explicit SIMULATED query returns only SIMULATED rows and flags non-live eligibility.
  const simRes = await request(`/api/monitors/${simOnlyId}/analytics?source=SIMULATED`, owner.token);
  assert.equal(simRes.status, 200);
  const simBody = await simRes.json();
  assert.equal(simBody.data.provenance.source, "SIMULATED");
  assert.equal(simBody.data.provenance.eligibleForLiveAnalytics, false);
  assert.equal(simBody.data.provenance.attestationStatus, "UNATTESTED");
  assert.equal(simBody.data.hasData, true);
  assert.equal(simBody.data.summary.totalChecks, 2);
  assert.equal(simBody.data.summary.observedSuccessRate, 100);
  assert.equal(simBody.data.summary.latency.avgMs, 20);

  // Explicit UNKNOWN check history masks raw diagnostics and empty string to LEGACY_ERROR.
  const unknownChecksRes = await request(`/api/monitors/${simOnlyId}/checks?source=UNKNOWN`, owner.token);
  assert.equal(unknownChecksRes.status, 200);
  const unknownChecksText = await unknownChecksRes.text();
  const unknownChecks = JSON.parse(unknownChecksText);
  assertNoLeakage(unknownChecks, unknownChecksText);
  assert.equal(unknownChecks.data.length, 2);
  assert.deepEqual(unknownChecks.data.map((row: { errorCode: string | null }) => row.errorCode), ["LEGACY_ERROR", "LEGACY_ERROR"]);

  // Mixed monitor default LIVE excludes SIMULATED and UNKNOWN from numerator, denominator, and latency.
  const mixedRes = await request(`/api/monitors/${mixedId}/analytics`, owner.token);
  assert.equal(mixedRes.status, 200);
  const mixed = await mixedRes.json();
  assert.equal(mixed.data.summary.totalChecks, 1);
  assert.equal(mixed.data.summary.upChecks, 1);
  assert.equal(mixed.data.summary.observedSuccessRate, 100);
  assert.equal(mixed.data.summary.latency.avgMs, 40);
  assert.deepEqual(mixed.data.provenanceCounts, { LIVE: 1, SIMULATED: 1, UNKNOWN: 1 });
});

test("exact percentile_cont latency metrics, invalid response exclusion, and check-weighted overview", async () => {
  const fleetOwner = await createDirectAccount("fleet");
  const monitorA = await createMonitor(fleetOwner, "Monitor A (older)");
  const monitorB = await createMonitor(fleetOwner, "Monitor B (newer)", false);
  const base = Date.now() - 30 * 60 * 1000;

  // Monitor A: 8 UP + 2 HTTP-responded DOWN (measured 10..100ms) + TIMEOUT (null) + NETWORK_FAILURE (null) + negative (-5ms).
  await prisma.monitorCheck.createMany({
    data: [
      ...[10, 20, 30, 40, 50, 60, 70, 80].map((ms, i) => ({
        monitorId: monitorA,
        status: CheckStatus.UP,
        source: CheckSource.LIVE,
        statusCode: 200,
        responseTime: ms,
        checkedAt: new Date(base + i * 1000),
      })),
      { monitorId: monitorA, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: 503, responseTime: 90, errorMessage: "UNEXPECTED_STATUS", checkedAt: new Date(base + 8000) },
      { monitorId: monitorA, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: 302, responseTime: 100, errorMessage: "REDIRECT_REFUSED", checkedAt: new Date(base + 9000) },
      { monitorId: monitorA, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: null, responseTime: null, errorMessage: "TIMEOUT", checkedAt: new Date(base + 10000) },
      { monitorId: monitorA, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: null, responseTime: null, errorMessage: "NETWORK_FAILURE", checkedAt: new Date(base + 11000) },
      { monitorId: monitorA, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: 500, responseTime: -5, errorMessage: "UNEXPECTED_STATUS", checkedAt: new Date(base + 12000) },
      // Monitor B: 2 UP checks (100% on its own) to verify check-weighted fleet rate: 10 / 15 = 66.67%.
      { monitorId: monitorB, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 20, checkedAt: new Date(base + 13000) },
      { monitorId: monitorB, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 30, checkedAt: new Date(base + 14000) },
    ],
  });

  const analyticsRes = await request(`/api/monitors/${monitorA}/analytics?range=24h`, fleetOwner.token);
  assert.equal(analyticsRes.status, 200);
  const analyticsText = await analyticsRes.text();
  const analyticsBody = JSON.parse(analyticsText);
  assertNoLeakage(analyticsBody, analyticsText);
  assert.deepEqual(analyticsBody.data.summary, {
    totalChecks: 13,
    upChecks: 8,
    downChecks: 5,
    observedSuccessRate: 61.54,
    latency: {
      sampleCount: 10,
      excludedCount: 3,
      isLowSample: true,
      avgMs: 55,
      minMs: 10,
      maxMs: 100,
      p50Ms: 55,
      p95Ms: 95.5,
      p99Ms: 99.1,
    },
  });
  assert.equal(analyticsBody.data.series.length, 24);

  const overviewRes = await request("/api/analytics/overview?range=24h&page=1&limit=10", fleetOwner.token);
  assert.equal(overviewRes.status, 200);
  const overviewText = await overviewRes.text();
  const overview = JSON.parse(overviewText);
  assertNoLeakage(overview, overviewText);
  assert.deepEqual(overview.data.monitorCounts, { total: 2, active: 1, disabled: 1 });
  assert.equal(overview.data.summary.totalChecks, 15);
  assert.equal(overview.data.summary.upChecks, 10);
  assert.equal(overview.data.summary.observedSuccessRate, 66.67);
  // Ordered createdAt DESC, id DESC -> Monitor B first, Monitor A second.
  assert.deepEqual(overview.data.monitors.map((m: { id: string }) => m.id), [monitorB, monitorA]);
  assert.equal(overview.data.monitors[0].observedSuccessRate, 100);
  assert.equal(overview.data.monitors[1].observedSuccessRate, 61.54);

  // Empty account returns zeroes/nulls and 24 empty buckets without error.
  const emptyRes = await request("/api/analytics/overview?range=24h", emptyOwner.token);
  assert.equal(emptyRes.status, 200);
  const emptyBody = await emptyRes.json();
  assert.deepEqual(emptyBody.data.monitorCounts, { total: 0, active: 0, disabled: 0 });
  assert.equal(emptyBody.data.hasData, false);
  assert.equal(emptyBody.data.summary.observedSuccessRate, null);
  assert.equal(emptyBody.data.series.length, 24);
  assert.deepEqual(emptyBody.data.monitors, []);
  assert.equal(emptyBody.data.pagination.totalPages, 0);
});

test("half-open UTC boundaries, multi-range bucket counts, and deterministic tie-break pagination", async () => {
  const boundaryOwner = await createDirectAccount("boundary");
  const monitorId = await createMonitor(boundaryOwner, "Boundary Monitor");
  const now = new Date("2026-12-24T12:00:00.000Z");
  const dayMs = 24 * 60 * 60 * 1000;
  const start24h = new Date(now.getTime() - dayMs);

  const sameTime = new Date(start24h.getTime() + 60_000);
  const tieIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()].sort().reverse();

  await prisma.monitorCheck.createMany({
    data: [
      { monitorId, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 10, checkedAt: new Date(start24h.getTime() - 1) }, // excluded
      { monitorId, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 20, checkedAt: start24h }, // included, bucket 0
      { monitorId, status: CheckStatus.DOWN, source: CheckSource.LIVE, statusCode: 500, responseTime: 30, errorMessage: "UNEXPECTED_STATUS", checkedAt: new Date(now.getTime() - 1) }, // included, bucket 23
      { monitorId, status: CheckStatus.UP, source: CheckSource.LIVE, statusCode: 200, responseTime: 40, checkedAt: now }, // excluded
      ...tieIds.map((id) => ({
        id,
        monitorId,
        status: CheckStatus.UP,
        source: CheckSource.LIVE,
        statusCode: 200,
        responseTime: 50,
        checkedAt: sameTime,
      })),
    ],
  });

  const result24h = await getMonitorAnalytics(boundaryOwner.id, monitorId, { range: "24h", source: CheckSource.LIVE }, now);
  assert.equal(result24h.summary.totalChecks, 7);
  assert.equal(result24h.series.length, 24);
  assert.equal(result24h.series[0].totalChecks, 6);
  assert.equal(result24h.series[23].totalChecks, 1);

  const result7d = await getMonitorAnalytics(boundaryOwner.id, monitorId, { range: "7d", source: CheckSource.LIVE }, now);
  // Includes start24h - 1ms; still excludes the exact upper boundary `now`.
  assert.equal(result7d.summary.totalChecks, 8);
  assert.equal(result7d.series.length, 28);

  const result30d = await getMonitorAnalytics(boundaryOwner.id, monitorId, { range: "30d", source: CheckSource.LIVE }, now);
  assert.equal(result30d.summary.totalChecks, 8);
  assert.equal(result30d.series.length, 30);

  // Verify HTTP range queries return expected bucket counts.
  const http7d = await request(`/api/monitors/${monitorId}/analytics?range=7d`, boundaryOwner.token);
  assert.equal(http7d.status, 200);
  assert.equal((await http7d.json()).data.series.length, 28);

  const http30d = await request(`/api/monitors/${monitorId}/analytics?range=30d`, boundaryOwner.token);
  assert.equal(http30d.status, 200);
  assert.equal((await http30d.json()).data.series.length, 30);

  // Deterministic pagination over identical checkedAt values ordered by checkedAt DESC, id DESC.
  const p1 = await getMonitorChecks(boundaryOwner.id, monitorId, { range: "24h", source: CheckSource.LIVE, status: CheckStatus.UP, page: 1, limit: 2 }, now);
  const p2 = await getMonitorChecks(boundaryOwner.id, monitorId, { range: "24h", source: CheckSource.LIVE, status: CheckStatus.UP, page: 2, limit: 2 }, now);
  const p3 = await getMonitorChecks(boundaryOwner.id, monitorId, { range: "24h", source: CheckSource.LIVE, status: CheckStatus.UP, page: 3, limit: 2 }, now);
  assert.equal(p1.pagination.total, 6);
  assert.equal(p1.pagination.totalPages, 3);
  const combined = [...p1.checks, ...p2.checks, ...p3.checks].map((c) => c.id);
  assert.equal(new Set(combined).size, 6);
  assert.deepEqual(combined.slice(0, 5), tieIds);

  // Overview service direct check with exact window.
  const overview = await getAnalyticsOverview(boundaryOwner.id, { range: "24h", source: CheckSource.LIVE, page: 1, limit: 10 }, now);
  assert.equal(overview.summary.totalChecks, 7);
});

test("config resets retain history, deletion cascades, and quarantine blocks analytics reads with 503", async () => {
  const lifecycleOwner = await createDirectAccount("lifecycle");
  const monitorId = await createMonitor(lifecycleOwner, "Lifecycle Monitor");

  await prisma.monitorCheck.create({
    data: {
      monitorId,
      status: CheckStatus.UP,
      source: CheckSource.LIVE,
      statusCode: 200,
      responseTime: 33,
      checkedAt: new Date(Date.now() - 2 * 60 * 1000),
    },
  });

  // Config reset sets projection back to PENDING/UNKNOWN while retaining check history.
  const patchRes = await request(`/api/monitors/${monitorId}`, lifecycleOwner.token, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedStatus: 201 }),
  });
  assert.equal(patchRes.status, 200);

  const afterReset = await request(`/api/monitors/${monitorId}/analytics`, lifecycleOwner.token);
  assert.equal(afterReset.status, 200);
  const resetBody = await afterReset.json();
  assert.equal(resetBody.data.monitor.status, "PENDING");
  assert.equal(resetBody.data.monitor.statusSource, "UNKNOWN");
  assert.equal(resetBody.data.summary.totalChecks, 1);

  // Unconfirmed write quarantine must fail closed with 503 MONITOR_WRITE_UNCONFIRMED.
  let released = false;
  await assert.rejects(
    monitorChanges.mutate(
      { ownerId: lifecycleOwner.id, id: monitorId },
      undefined,
      async () => {
        throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => released);
      },
    ),
    MonitorWriteError,
  );

  try {
    for (const path of [
      `/api/monitors/${monitorId}/checks`,
      `/api/monitors/${monitorId}/analytics`,
      "/api/analytics/overview",
    ]) {
      const quarantined = await request(path, lifecycleOwner.token);
      assert.equal(quarantined.status, 503, `Expected 503 for quarantined ${path}`);
      assertNoStore(quarantined);
      const body = await quarantined.json();
      assert.equal(body.code, "MONITOR_WRITE_UNCONFIRMED");
    }

    // Quarantine on one tenant must never leak or block another tenant.
    const otherOverview = await request("/api/analytics/overview", other.token);
    assert.equal(otherOverview.status, 200);
    assertNoStore(otherOverview);

    const crossTenantProbe = await request(`/api/monitors/${monitorId}/analytics`, other.token);
    assert.equal(crossTenantProbe.status, 404);
    assertNoStore(crossTenantProbe);
    assert.deepEqual(await crossTenantProbe.json(), { success: false, message: "Monitor unavailable" });
  } finally {
    released = true;
    await monitorChanges.reconcile(true);
  }

  // Uppercase UUID parameters normalize cleanly and return the owned monitor's data.
  const upperRes = await request(`/api/monitors/${monitorId.toUpperCase()}/analytics`, lifecycleOwner.token);
  assert.equal(upperRes.status, 200);
  assertNoStore(upperRes);
  assert.equal((await upperRes.json()).data.monitor.id, monitorId);

  // Delete cascades history and removes monitor from overview analytics.
  const del = await request(`/api/monitors/${monitorId}`, lifecycleOwner.token, { method: "DELETE" });
  assert.equal(del.status, 204);

  const afterDelete = await request("/api/analytics/overview", lifecycleOwner.token);
  assert.equal(afterDelete.status, 200);
  const afterDeleteBody = await afterDelete.json();
  assert.equal(afterDeleteBody.data.monitorCounts.total, 0);
  assert.equal(afterDeleteBody.data.summary.totalChecks, 0);
});
