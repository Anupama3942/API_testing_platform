import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import {
  CheckSource,
  IncidentResolutionReason,
  IncidentStatus,
  NotificationEventType,
  Prisma,
} from "@prisma/client";

import app from "../src/app";
import prisma, { confirmationDatabase } from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import type { CheckOutcome } from "../src/monitoring/contracts";
import { MonitorWriteError } from "../src/monitoring/monitor-changes";
import { updateMonitor } from "../src/services/monitor.service";
import { createIncidentNotification } from "../src/services/notification.service";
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
const down500: CheckOutcome = {
  status: "DOWN",
  statusCode: 500,
  responseTime: 180,
  errorMessage: "UNEXPECTED_STATUS",
};
const up200: CheckOutcome = {
  status: "UP",
  statusCode: 200,
  responseTime: 40,
  errorMessage: null,
};

async function createOwner() {
  const user = await prisma.user.create({
    data: {
      name: "Notification Test Owner",
      email: `notif-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  return { id: user.id, token: generateAccessToken(user.id) };
}

async function createMonitor(userId: string, url = "https://private.fixture.example.org/secret?token=hide") {
  return prisma.monitor.create({
    data: {
      userId,
      name: "Billing API",
      url,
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

function api(path: string, token?: string, method = "GET") {
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${origin}${path}`, { method, headers, signal: AbortSignal.timeout(10_000) });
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

test("DOWN/DOWN creates 1 OPEN notification, non-transitions create 0, UP/UP creates 1 RESOLVED notification", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);

  // Transient failure creates zero notifications
  await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, up200);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 0);

  // 2 consecutive DOWNs -> 1 OPEN notification
  await saveCheck(repo, monitor.id, downTimeout);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 0);
  await saveCheck(repo, monitor.id, down500);
  let rows = await prisma.notification.findMany({ where: { userId: owner.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].eventType, NotificationEventType.INCIDENT_OPENED);
  assert.equal(rows[0].source, CheckSource.LIVE);
  assert.equal(rows[0].readAt, null);

  // 3rd DOWN (UPDATE_OPEN) and 1st UP (still OPEN) create NO extra notifications
  await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, up200);
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 1);

  // 2nd UP -> 1 RESOLVED notification
  await saveCheck(repo, monitor.id, up200);
  rows = await prisma.notification.findMany({
    where: { userId: owner.id },
    orderBy: { createdAt: "asc" },
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].eventType, NotificationEventType.INCIDENT_OPENED);
  assert.equal(rows[1].eventType, NotificationEventType.INCIDENT_RESOLVED);
  assert.equal(rows[1].incidentId, rows[0].incidentId);
});

test("duplicate, stale, and concurrent notification inserts preserve exactly-once semantics", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);

  const [staleSnapshot] = await repo.candidates([monitor.id]);
  const d1 = await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, downTimeout);

  // Duplicate attemptId fails atomically without adding notification
  const [fresh] = await repo.candidates([monitor.id]);
  await assert.rejects(repo.save(fresh, d1, downTimeout, new AbortController().signal), { code: "P2002" });
  // Stale snapshot rejected
  assert.equal(await repo.save(staleSnapshot, randomUUID(), up200, new AbortController().signal), "stale");

  const [incident] = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(await prisma.notification.count({ where: { incidentId: incident.id } }), 1);

  // Direct DB duplicate rejected by UNIQUE (incidentId, eventType)
  await assert.rejects(
    prisma.notification.create({
      data: {
        userId: owner.id,
        incidentId: incident.id,
        eventType: NotificationEventType.INCIDENT_OPENED,
        source: CheckSource.LIVE,
        title: "Duplicate",
        message: "Duplicate should be blocked by unique index",
      },
    }),
    (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002",
  );

  // Concurrent helper calls preserve exactly-once via skipDuplicates
  await Promise.all([
    prisma.$transaction((tx) =>
      createIncidentNotification(tx, {
        userId: owner.id,
        incidentId: incident.id,
        eventType: NotificationEventType.INCIDENT_OPENED,
        source: CheckSource.LIVE,
        errorCode: "TIMEOUT",
      }),
    ),
    prisma.$transaction((tx) =>
      createIncidentNotification(tx, {
        userId: owner.id,
        incidentId: incident.id,
        eventType: NotificationEventType.INCIDENT_OPENED,
        source: CheckSource.LIVE,
        errorCode: "TIMEOUT",
      }),
    ),
  ]);
  assert.equal(await prisma.notification.count({ where: { incidentId: incident.id } }), 1);
});

test("lost commit acknowledgement reconciles without replay and produces exactly 1 notification", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const baseRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);
  await saveCheck(baseRepo, monitor.id, downTimeout);

  let writes = 0;
  const flakyTx = new Proxy(prisma.$transaction.bind(prisma), {
    async apply(operation, thisArg, args) {
      const result = await Reflect.apply(operation, thisArg, args);
      if (writes++ === 0) throw new Error("Synthetic lost commit acknowledgement");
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
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 1);
});

test("provenance separation, config-reset notification, tenant isolation, idempotent read, pagination, and cascade delete", async () => {
  const owner = await createOwner();
  const other = await createOwner();
  const secretUrl = "https://secret.example.test/internal?key=never-expose";
  const monitor = await createMonitor(owner.id, secretUrl);
  const liveRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);
  const simRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.SIMULATED);

  // Open LIVE incident (1 LIVE OPEN notification)
  await saveCheck(liveRepo, monitor.id, downTimeout);
  await saveCheck(liveRepo, monitor.id, downTimeout);

  // Open SIMULATED incident (1 SIMULATED OPEN notification)
  await saveCheck(simRepo, monitor.id, down500);
  await saveCheck(simRepo, monitor.id, down500);

  // Config reset closes both OPEN incidents -> 2 RESOLVED notifications (4 total)
  await updateMonitor(owner.id, monitor.id, { expectedStatus: 204 });

  // Add legacy UNKNOWN incident + notification with sensitive text to verify redaction
  const legacyInc = await prisma.incident.create({
    data: {
      monitorId: monitor.id,
      source: CheckSource.UNKNOWN,
      status: IncidentStatus.RESOLVED,
      title: `Legacy ${secretUrl}`,
      description: "raw secret",
      errorCode: "LEGACY_ERROR",
      startedAt: new Date("2025-01-01T00:00:00.000Z"),
      resolvedAt: new Date("2025-01-01T00:02:00.000Z"),
      resolutionReason: IncidentResolutionReason.LEGACY_UNKNOWN,
    },
  });
  await prisma.notification.create({
    data: {
      userId: owner.id,
      incidentId: legacyInc.id,
      eventType: NotificationEventType.INCIDENT_OPENED,
      source: CheckSource.UNKNOWN,
      title: `Raw ${secretUrl}`,
      message: "Bearer raw-secret-token",
    },
  });

  // Unauthenticated -> 401 + no-store
  const unauthList = await api("/api/notifications");
  assert.equal(unauthList.status, 401);
  assert.equal(unauthList.headers.get("cache-control"), "no-store");
  const unauthCount = await api("/api/notifications/unread-count");
  assert.equal(unauthCount.status, 401);
  assert.equal(unauthCount.headers.get("cache-control"), "no-store");

  // Unread count separated by source
  const countRes = await api("/api/notifications/unread-count", owner.token);
  assert.equal(countRes.status, 200);
  assert.equal(countRes.headers.get("cache-control"), "no-store");
  const countBody = await countRes.json();
  assert.deepEqual(countBody.data, {
    unreadCount: 5,
    unreadBySource: { LIVE: 2, SIMULATED: 2, UNKNOWN: 1 },
  });

  // List paginated & newest-first, zero URL/secret leakage
  const page1Res = await api("/api/notifications?page=1&limit=2", owner.token);
  assert.equal(page1Res.status, 200);
  assert.equal(page1Res.headers.get("cache-control"), "no-store");
  const page1Text = await page1Res.text();
  assert.ok(!page1Text.includes("secret.example.test"));
  assert.ok(!page1Text.includes("raw-secret-token"));
  const page1 = JSON.parse(page1Text);
  assert.equal(page1.data.notifications.length, 2);
  assert.equal(page1.data.pagination.total, 5);
  assert.equal(page1.data.pagination.totalPages, 3);
  assert.ok(new Date(page1.data.notifications[0].createdAt) >= new Date(page1.data.notifications[1].createdAt));

  // Source filter preserves separation
  const liveOnlyRes = await api("/api/notifications?source=LIVE", owner.token);
  const liveOnly = await liveOnlyRes.json();
  assert.equal(liveOnly.data.notifications.length, 2);
  assert.equal(liveOnly.data.unreadCount, 2);
  assert.ok(liveOnly.data.notifications.every((n: { source: string; provenance: { attestationStatus: string } }) => n.source === "LIVE" && n.provenance.attestationStatus === "UNATTESTED"));

  // Cross-tenant list is empty; cross-tenant & missing mark-read return identical 404
  const otherList = await (await api("/api/notifications", other.token)).json();
  assert.equal(otherList.data.notifications.length, 0);
  assert.equal(otherList.data.unreadCount, 0);

  const targetId = liveOnly.data.notifications[0].id as string;
  const crossMark = await api(`/api/notifications/${targetId}/read`, other.token, "PATCH");
  const missMark = await api(`/api/notifications/${randomUUID()}/read`, other.token, "PATCH");
  assert.equal(crossMark.status, 404);
  assert.equal(missMark.status, 404);
  assert.deepEqual(await crossMark.json(), await missMark.json());

  // Idempotent mark-as-read preserves original readAt timestamp
  const read1 = await (await api(`/api/notifications/${targetId}/read`, owner.token, "PATCH")).json();
  assert.equal(read1.data.isRead, true);
  assert.ok(read1.data.readAt);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const read2 = await (await api(`/api/notifications/${targetId}/read`, owner.token, "PATCH")).json();
  assert.equal(read2.data.isRead, true);
  assert.equal(read2.data.readAt, read1.data.readAt);

  // Unread count decremented by 1
  const afterCount = await (await api("/api/notifications/unread-count", owner.token)).json();
  assert.equal(afterCount.data.unreadCount, 4);
  assert.equal(afterCount.data.unreadBySource.LIVE, 1);

  // Delete monitor cascades checks -> incidents -> notifications
  await prisma.monitor.delete({ where: { id: monitor.id } });
  assert.equal(await prisma.notification.count({ where: { userId: owner.id } }), 0);
});
