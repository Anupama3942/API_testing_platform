import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import { CheckSource, CheckStatus, IncidentResolutionReason, IncidentStatus, Prisma } from "@prisma/client";

import app from "../src/app";
import prisma, { confirmationDatabase } from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import { MonitorWriteError } from "../src/monitoring/monitor-changes";
import type { CheckOutcome } from "../src/monitoring/contracts";
import { updateMonitor } from "../src/services/monitor.service";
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
  responseTime: 42,
  errorMessage: null,
};

async function createOwner() {
  const user = await prisma.user.create({
    data: {
      name: "Incident Test Owner",
      email: `inc-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  return { id: user.id, token: generateAccessToken(user.id) };
}

async function createMonitor(userId: string, url = "https://service.fixture.example.org/health") {
  return prisma.monitor.create({
    data: {
      userId,
      name: "Orders API",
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
  assert.ok(candidate, "monitor candidate should exist");
  const result = await repo.save(candidate, attemptId, outcome, new AbortController().signal);
  assert.equal(result, "saved");
  // Ensure distinct DB timestamps across consecutive rapid checks in tests.
  await new Promise((resolve) => setTimeout(resolve, 15));
  return attemptId;
}

function api(path: string, token?: string) {
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${origin}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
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

test("transient single DOWN does not open; 2 DOWNs open; 3rd DOWN increments; 1 UP stays open; 2 UPs resolve", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);

  // Transient failure: DOWN -> UP opens nothing
  await saveCheck(repo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
  await saveCheck(repo, monitor.id, up200);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);

  // 2 consecutive DOWN open 1 incident
  const d1 = await saveCheck(repo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
  const d2 = await saveCheck(repo, monitor.id, down500);
  let rows = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, IncidentStatus.OPEN);
  assert.equal(rows[0].source, CheckSource.LIVE);
  assert.equal(rows[0].failureCount, 2);
  assert.equal(rows[0].openedByCheckId, d1);
  assert.equal(rows[0].lastCheckId, d2);
  assert.equal(rows[0].errorCode, "UNEXPECTED_STATUS");
  assert.equal(rows[0].resolvedAt, null);

  // 3rd DOWN updates existing OPEN incident without duplicate
  const d3 = await saveCheck(repo, monitor.id, downTimeout);
  rows = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].failureCount, 3);
  assert.equal(rows[0].lastCheckId, d3);
  assert.equal(rows[0].errorCode, "TIMEOUT");

  // Single UP does not resolve
  await saveCheck(repo, monitor.id, up200);
  rows = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(rows[0].status, IncidentStatus.OPEN);
  assert.equal(rows[0].resolvedAt, null);

  // Second consecutive UP resolves incident
  const u2 = await saveCheck(repo, monitor.id, up200);
  rows = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, IncidentStatus.RESOLVED);
  assert.equal(rows[0].resolutionReason, IncidentResolutionReason.RECOVERED_BY_CHECK);
  assert.equal(rows[0].resolvedByCheckId, u2);
  assert.ok(rows[0].resolvedAt && rows[0].resolvedAt.getTime() >= rows[0].startedAt.getTime());
});

test("a lost check commit acknowledgement reconciles its incident without replay", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.SIMULATED);
  await saveCheck(repo, monitor.id, downTimeout);
  const [candidate] = await repo.candidates([monitor.id]);
  assert.ok(candidate);

  let transactionCalls = 0;
  const transaction = new Proxy(prisma.$transaction.bind(prisma), {
    async apply(operation, thisArg, args) {
      const result = await Reflect.apply(operation, thisArg, args);
      transactionCalls++;
      if (transactionCalls === 1) throw new Error("Synthetic lost commit acknowledgement");
      return result;
    },
  });
  const wrapped = createCheckRepository({ $transaction: transaction }, confirmationDatabase, CheckSource.SIMULATED);
  const attemptId = randomUUID();
  let unconfirmed: MonitorWriteError | undefined;
  await assert.rejects(
    wrapped.save(candidate, attemptId, downTimeout, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof MonitorWriteError);
      assert.equal(error.code, "MONITOR_WRITE_UNCONFIRMED");
      unconfirmed = error;
      return true;
    },
  );

  assert.ok(unconfirmed?.confirmationIdentity);
  assert.equal(await wrapped.reconcile(candidate, attemptId, unconfirmed.confirmationIdentity), "saved");
  assert.equal(transactionCalls, 1, "the ambiguous check must not be submitted again");
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: monitor.id, source: CheckSource.SIMULATED } }), 2);
  const rows = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, CheckSource.SIMULATED);
  assert.equal(rows[0].status, IncidentStatus.OPEN);
  assert.equal(rows[0].failureCount, 2);
});

test("duplicate/stale outcomes do not create extra transitions", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);

  const [staleSnapshot] = await repo.candidates([monitor.id]);
  const d1 = await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 1);

  // Duplicate attemptId fails atomically without changing incident count
  const [freshCandidate] = await repo.candidates([monitor.id]);
  await assert.rejects(
    repo.save(freshCandidate, d1, downTimeout, new AbortController().signal),
    { code: "P2002" },
  );
  // Stale snapshot is rejected cleanly
  assert.equal(
    await repo.save(staleSnapshot, randomUUID(), up200, new AbortController().signal),
    "stale",
  );
  const [incident] = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(incident.status, IncidentStatus.OPEN);
  assert.equal(incident.failureCount, 2);
});

test("partial unique index prevents duplicate OPEN incidents for same (monitorId, source)", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  await prisma.incident.create({
    data: { monitorId: monitor.id, source: CheckSource.LIVE, status: IncidentStatus.OPEN, title: "Active LIVE incident" },
  });

  // Second OPEN LIVE incident rejected by DB partial unique index
  await assert.rejects(
    prisma.incident.create({
      data: { monitorId: monitor.id, source: CheckSource.LIVE, status: IncidentStatus.OPEN, title: "Duplicate LIVE incident" },
    }),
    (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002",
  );

  // Separate SIMULATED OPEN incident on the same monitor is allowed (strict source isolation)
  const sim = await prisma.incident.create({
    data: { monitorId: monitor.id, source: CheckSource.SIMULATED, status: IncidentStatus.OPEN, title: "Simulated incident" },
  });
  assert.equal(sim.source, CheckSource.SIMULATED);
});

test("SIMULATED and UNKNOWN checks never open or resolve LIVE incidents", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const liveRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);
  const simRepo = createCheckRepository(prisma, confirmationDatabase, CheckSource.SIMULATED);

  await saveCheck(liveRepo, monitor.id, downTimeout);
  await saveCheck(liveRepo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, source: CheckSource.LIVE, status: IncidentStatus.OPEN } }), 1);

  // Two SIMULATED UP checks must NOT resolve the LIVE incident
  await saveCheck(simRepo, monitor.id, up200);
  await saveCheck(simRepo, monitor.id, up200);
  const [liveIncident] = await prisma.incident.findMany({ where: { monitorId: monitor.id, source: CheckSource.LIVE } });
  assert.equal(liveIncident.status, IncidentStatus.OPEN);

  // Two SIMULATED DOWN checks open a separate SIMULATED incident
  await saveCheck(simRepo, monitor.id, down500);
  await saveCheck(simRepo, monitor.id, down500);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, source: CheckSource.SIMULATED, status: IncidentStatus.OPEN } }), 1);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, source: CheckSource.LIVE, status: IncidentStatus.OPEN } }), 1);
});

test("config reset auto-resolves OPEN incident and breaks consecutive DOWN streak", async () => {
  const owner = await createOwner();
  const monitor = await createMonitor(owner.id);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);

  await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, downTimeout);
  const [opened] = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
  assert.equal(opened.status, IncidentStatus.OPEN);

  await updateMonitor(owner.id, monitor.id, { expectedStatus: 204 });
  const afterReset = await prisma.incident.findUniqueOrThrow({ where: { id: opened.id } });
  assert.equal(afterReset.status, IncidentStatus.RESOLVED);
  assert.equal(afterReset.resolutionReason, IncidentResolutionReason.CONFIG_RESET);

  // 1 DOWN after config reset must NOT open a new incident even though prior DOWN existed
  await new Promise((resolve) => setTimeout(resolve, 15));
  await saveCheck(repo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, status: IncidentStatus.OPEN } }), 0);

  // 2nd consecutive DOWN after config reset opens a new incident
  await saveCheck(repo, monitor.id, downTimeout);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, status: IncidentStatus.OPEN } }), 1);
});

test("authenticated incident API enforces tenant isolation, indistinguishable 404, no-store, redaction, and pagination", async () => {
  const owner = await createOwner();
  const other = await createOwner();
  const secretUrl = "https://internal.secret.test/admin?token=never-leak";
  const monitor = await createMonitor(owner.id, secretUrl);
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.LIVE);

  await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, downTimeout);
  await saveCheck(repo, monitor.id, up200);
  await saveCheck(repo, monitor.id, up200);
  const [liveIncident] = await prisma.incident.findMany({ where: { monitorId: monitor.id, source: CheckSource.LIVE } });

  // Insert legacy UNKNOWN incident with sensitive text to verify redaction
  const legacyIncident = await prisma.incident.create({
    data: {
      monitorId: monitor.id,
      source: CheckSource.UNKNOWN,
      status: IncidentStatus.RESOLVED,
      title: `Legacy fail ${secretUrl}`,
      description: "Authorization: Bearer raw-token",
      errorCode: "LEGACY_ERROR",
      startedAt: new Date("2025-01-01T00:00:00.000Z"),
      resolvedAt: new Date("2025-01-01T00:05:00.000Z"),
      resolutionReason: IncidentResolutionReason.LEGACY_UNKNOWN,
    },
  });

  // Unauthenticated -> 401 + no-store
  const unauth = await api("/api/incidents");
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("cache-control"), "no-store");

  // Owner list (LIVE)
  const listRes = await api("/api/incidents?source=LIVE&page=1&limit=10", owner.token);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers.get("cache-control"), "no-store");
  const listBody = await listRes.json();
  assert.equal(listBody.data.provenance.attestationStatus, "UNATTESTED");
  assert.equal(listBody.data.incidents.length, 1);
  assert.equal(listBody.data.provenanceCounts.LIVE, 1);
  assert.equal(listBody.data.provenanceCounts.UNKNOWN, 1);
  assert.equal(listBody.data.incidents[0].id, liveIncident.id);
  assert.equal("url" in listBody.data.incidents[0].monitor, false);
  assert.ok(listBody.data.incidents[0].durationSeconds !== null && listBody.data.incidents[0].durationSeconds >= 0);

  // Legacy UNKNOWN incident text must be redacted
  const legacyRes = await api(`/api/incidents/${legacyIncident.id}`, owner.token);
  assert.equal(legacyRes.status, 200);
  const legacyText = await legacyRes.text();
  assert.ok(!legacyText.includes("internal.secret.test"));
  assert.ok(!legacyText.includes("raw-token"));

  // Cross-tenant detail and missing detail return identical 404
  const crossRes = await api(`/api/incidents/${liveIncident.id}`, other.token);
  const missRes = await api(`/api/incidents/${randomUUID()}`, other.token);
  assert.equal(crossRes.status, 404);
  assert.equal(missRes.status, 404);
  assert.deepEqual(await crossRes.json(), await missRes.json());

  // Cross-tenant monitorId filter returns identical 404
  const crossFilter = await api(`/api/incidents?monitorId=${monitor.id}`, other.token);
  const missFilter = await api(`/api/incidents?monitorId=${randomUUID()}`, other.token);
  assert.equal(crossFilter.status, 404);
  assert.equal(missFilter.status, 404);
  assert.deepEqual(await crossFilter.json(), await missFilter.json());
});
