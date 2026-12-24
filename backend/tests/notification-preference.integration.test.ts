import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import { CheckSource, IncidentStatus, NotificationEventType } from "@prisma/client";

import app from "../src/app";
import prisma, { confirmationDatabase } from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import type { CheckOutcome } from "../src/monitoring/contracts";
import { MonitorWriteError } from "../src/monitoring/monitor-changes";
import { updateMonitor } from "../src/services/monitor.service";
import { updateNotificationPreferences } from "../src/services/notification-preference.service";
import { generateAccessToken } from "../src/utils/jwt";

const createdUserIds: string[] = [];
let server: Server | undefined;
let origin = "";

const downTimeout: CheckOutcome = {
  status: "DOWN",
  statusCode: null,
  responseTime: null,
  errorMessage: "TIMEOUT",
};
const up200: CheckOutcome = {
  status: "UP",
  statusCode: 200,
  responseTime: 45,
  errorMessage: null,
};

async function createOwner() {
  const user = await prisma.user.create({
    data: {
      name: "Preference Test Owner",
      email: `pref-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  return { id: user.id, token: generateAccessToken(user.id) };
}

async function createMonitor(userId: string) {
  return prisma.monitor.create({
    data: {
      userId,
      name: "Orders API",
      url: "https://private.fixture.example.org/secret?key=hide",
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
  });
}

async function saveCheck(
  repo: ReturnType<typeof createCheckRepository>,
  monitorId: string,
  outcome: CheckOutcome,
  attemptId = randomUUID(),
) {
  const [candidate] = await repo.candidates([monitorId]);
  assert.ok(candidate);
  const result = await repo.save(candidate, attemptId, outcome, new AbortController().signal);
  assert.equal(result, "saved");
  await new Promise((resolve) => setTimeout(resolve, 15));
  return attemptId;
}

function api(path: string, token?: string, method = "GET", body?: unknown) {
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return fetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

before(async () => {
  await prisma.$connect();
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
  }
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await prisma.$disconnect();
});

test("defaults enabled, enforces auth/validation/no-store, updates independently, and isolates tenants", async () => {
  const owner = await createOwner();
  const other = await createOwner();

  // Unauthenticated -> 401 + no-store before body parsing
  const unauthGet = await api("/api/notification-preferences");
  assert.equal(unauthGet.status, 401);
  assert.equal(unauthGet.headers.get("cache-control"), "no-store");
  const unauthPatch = await api("/api/notification-preferences", undefined, "PATCH", "{broken");
  assert.equal(unauthPatch.status, 401);
  assert.equal(unauthPatch.headers.get("cache-control"), "no-store");

  // Default for existing/new user with no row
  const defRes = await api("/api/notification-preferences", owner.token);
  assert.equal(defRes.status, 200);
  assert.equal(defRes.headers.get("cache-control"), "no-store");
  const defBody = await defRes.json();
  assert.deepEqual(defBody.data, {
    incidentOpenedEnabled: true,
    incidentResolvedEnabled: true,
    updatedAt: null,
  });

  // Strict validation rejects unknown keys (including userId), non-booleans, empty body, malformed JSON
  for (const invalidBody of [
    {},
    { userId: other.id, incidentOpenedEnabled: false },
    { incidentOpenedEnabled: "false" },
    { incidentResolvedEnabled: 1 },
    "{not-json",
  ]) {
    const res = await api("/api/notification-preferences", owner.token, "PATCH", invalidBody);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }

  // Independent update of incidentOpenedEnabled leaves incidentResolvedEnabled true
  const patch1Res = await api("/api/notification-preferences", owner.token, "PATCH", {
    incidentOpenedEnabled: false,
  });
  assert.equal(patch1Res.status, 200);
  assert.equal(patch1Res.headers.get("cache-control"), "no-store");
  const patch1 = await patch1Res.json();
  assert.equal(patch1.data.incidentOpenedEnabled, false);
  assert.equal(patch1.data.incidentResolvedEnabled, true);
  assert.ok(typeof patch1.data.updatedAt === "string");

  // Idempotent repeat update
  const patchRepeat = await (await api("/api/notification-preferences", owner.token, "PATCH", {
    incidentOpenedEnabled: false,
  })).json();
  assert.equal(patchRepeat.data.incidentOpenedEnabled, false);
  assert.equal(patchRepeat.data.incidentResolvedEnabled, true);

  // Tenant B remains unaffected at defaults
  const otherPrefs = await (await api("/api/notification-preferences", other.token)).json();
  assert.equal(otherPrefs.data.incidentOpenedEnabled, true);
  assert.equal(otherPrefs.data.incidentResolvedEnabled, true);

  // Deleting user cascades preference row
  const temp = await createOwner();
  await api("/api/notification-preferences", temp.token, "PATCH", { incidentResolvedEnabled: false });
  assert.equal(await prisma.notificationPreference.count({ where: { userId: temp.id } }), 1);
  await prisma.user.delete({ where: { id: temp.id } });
  assert.equal(await prisma.notificationPreference.count({ where: { userId: temp.id } }), 0);
});

test("disabled OPENED and RESOLVED preferences suppress future alerts while preserving incidents and history", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const liveRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);
  const simRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.SIMULATED);

  // Baseline: both enabled -> 1 LIVE OPEN notification exists
  await saveCheck(liveRepo, monitor.id, downTimeout);
  await saveCheck(liveRepo, monitor.id, downTimeout);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 1);

  // Disable RESOLVED only -> existing OPEN history remains untouched, unread count stays 1
  await api("/api/notification-preferences", owner.token, "PATCH", { incidentResolvedEnabled: false });
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 1);
  const unreadBefore = await (await api("/api/notifications/unread-count", owner.token)).json();
  assert.equal(unreadBefore.data.unreadCount, 1);

  // Resolve incident via UP/UP -> incident transitions to RESOLVED, NO RESOLVED notification created
  await saveCheck(liveRepo, monitor.id, up200);
  await saveCheck(liveRepo, monitor.id, up200);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, status: IncidentStatus.RESOLVED } }), 1);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id, eventType: NotificationEventType.INCIDENT_RESOLVED } }), 0);

  // Disable OPENED, re-enable RESOLVED -> next DOWN/DOWN opens incident WITHOUT notification
  await api("/api/notification-preferences", owner.token, "PATCH", {
    incidentOpenedEnabled: false,
    incidentResolvedEnabled: true,
  });
  await saveCheck(liveRepo, monitor.id, downTimeout);
  await saveCheck(liveRepo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, status: IncidentStatus.OPEN } }), 1);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 1); // only original OPEN

  // Re-enabling OPENED does NOT retroactively emit notification for the already-open incident
  await api("/api/notification-preferences", owner.token, "PATCH", { incidentOpenedEnabled: true });
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 1);

  // Config-reset resolves the open incident and emits RESOLVED (now enabled)
  await updateMonitor(owner.id, monitor.id, { expectedStatus: 204 });
  assert.equal(await prisma.notification.count({ where: { userId: owner.id, eventType: NotificationEventType.INCIDENT_RESOLVED } }), 1);

  // Config-reset respects disabled RESOLVED as well; provenance remains separate
  await api("/api/notification-preferences", owner.token, "PATCH", { incidentResolvedEnabled: false });
  await saveCheck(simRepo, monitor.id, downTimeout);
  await saveCheck(simRepo, monitor.id, downTimeout);
  const simNotifs = await prisma.notification.findMany({
    where: { userId: owner.id, source: CheckSource.SIMULATED },
  });
  assert.equal(simNotifs.length, 1);
  assert.equal(simNotifs[0].eventType, NotificationEventType.INCIDENT_OPENED);
  await updateMonitor(owner.id, monitor.id, { expectedStatus: 200 });
  assert.equal(
    await prisma.notification.count({
      where: { userId: owner.id, source: CheckSource.SIMULATED, eventType: NotificationEventType.INCIDENT_RESOLVED },
    }),
    0,
  );

  // Existing notifications can still be marked read even when both flags are disabled
  await api("/api/notification-preferences", owner.token, "PATCH", {
    incidentOpenedEnabled: false,
    incidentResolvedEnabled: false,
  });
  const readRes = await api(`/api/notifications/${simNotifs[0].id}/read`, owner.token, "PATCH");
  assert.equal(readRes.status, 200);
  const readBody = await readRes.json();
  assert.equal(readBody.data.isRead, true);
});

test("lost commit ack with disabled preference reconciles incident with zero notifications", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const baseRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);
  await api("/api/notification-preferences", owner.token, "PATCH", { incidentOpenedEnabled: false });
  await saveCheck(baseRepo, monitor.id, downTimeout);

  let writes = 0;
  const flakyTx = new Proxy(prisma.$transaction.bind(prisma), {
    async apply(operation, thisArg, args) {
      const result = await Reflect.apply(operation, thisArg, args);
      if (writes++ === 0) throw new Error("Synthetic lost commit ack");
      return result;
    },
  });
  const flakyRepo = createCheckRepository({ $transaction: flakyTx }, confirmationDatabase, CheckSource.LIVE);
  const [candidate] = await baseRepo.candidates([monitor.id]);
  const attemptId = randomUUID();
  let identity: string | undefined;
  await assert.rejects(
    flakyRepo.save(candidate, attemptId, downTimeout, new AbortController().signal),
    (error) => {
      assert.ok(error instanceof MonitorWriteError);
      assert.equal(error.code, "MONITOR_WRITE_UNCONFIRMED");
      identity = error.confirmationIdentity;
      return true;
    },
  );
  assert.equal(await flakyRepo.reconcile(candidate, attemptId, identity), "saved");
  assert.equal(writes, 1);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, status: IncidentStatus.OPEN } }), 1);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 0);
});

test("concurrent preference updates and incident transitions stay linearizable without duplicates", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);
  await saveCheck(repo, monitor.id, downTimeout);

  const [candidate] = await repo.candidates([monitor.id]);
  const outcomes = await Promise.allSettled([
    updateNotificationPreferences(owner.id, { incidentOpenedEnabled: false }),
    repo.save(candidate, randomUUID(), downTimeout, new AbortController().signal),
  ]);

  // Every operation either succeeded cleanly or failed closed with MONITOR_BUSY
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      assert.ok(outcome.reason instanceof MonitorWriteError);
      assert.equal(outcome.reason.code, "MONITOR_BUSY");
    }
  }

  const notifCount = await prisma.notification.count({ where: { userId: owner.id } });
  const openCount = await prisma.incident.count({ where: { monitorId: monitor.id, status: IncidentStatus.OPEN } });
  assert.ok(notifCount === 0 || notifCount === 1);
  assert.ok(openCount === 0 || openCount === 1);
  if (openCount === 0) assert.equal(notifCount, 0);
});
