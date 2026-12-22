import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import prisma from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import { simulatedTransport } from "../src/monitoring/check-runner";
import type { Candidate, CheckOutcome, ControlledTransport } from "../src/monitoring/contracts";
import { readDestinationPolicy } from "../src/monitoring/destination-policy";
import { monitorChanges } from "../src/monitoring/monitor-changes";
import { MonitoringScheduler } from "../src/monitoring/scheduler";
import { deleteMonitor, updateMonitor } from "../src/services/monitor.service";
import { deferred, TestClock } from "./monitoring-test-clock";

const owners: string[] = [];
const fixtureUrl = "https://service.test/health";
const repo = createCheckRepository(prisma);
const up: CheckOutcome = { status: "UP", statusCode: 200, responseTime: 12, errorMessage: null };

before(async () => {
  let url: URL;
  try { url = new URL(process.env.DATABASE_URL ?? ""); }
  catch { throw new Error("A disposable PostgreSQL database is required"); }
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.ok(!url.searchParams.has("host") && !url.searchParams.has("hostaddr"));
  await prisma.$connect();
});

after(async () => {
  try {
    if (owners.length) await prisma.user.deleteMany({ where: { id: { in: owners } } });
  } finally {
    await prisma.$disconnect();
  }
});

async function fixture(isActive = true) {
  const owner = await prisma.user.create({
    data: { email: `day07-${randomUUID()}@example.test`, name: "Monitoring fixture", passwordHash: "fixture-only" },
    select: { id: true },
  });
  owners.push(owner.id);
  return prisma.monitor.create({
    data: { userId: owner.id, name: "Controlled monitor", url: fixtureUrl, isActive },
  });
}

function policy(row: Pick<Candidate, "id" | "userId" | "url" | "method">) {
  const result = readDestinationPolicy(JSON.stringify([{
    monitorId: row.id, userId: row.userId, url: row.url, method: row.method,
    fixture: { kind: "response", statusCode: 200 },
  }]));
  assert.ok(result);
  return result;
}

test("repository excludes disabled monitors and returns only the latest saved check", async () => {
  const active = await fixture();
  const disabled = await fixture(false);
  const recent = new Date("2025-01-01T01:00:00Z");
  await prisma.monitorCheck.createMany({ data: [
    { monitorId: active.id, status: "DOWN", checkedAt: new Date("2025-01-01T00:00:00Z") },
    { monitorId: active.id, status: "UP", checkedAt: recent },
  ] });
  const candidates = await repo.candidates([active.id, disabled.id]);
  assert.deepEqual(candidates.map(({ id, latestCheck }) => ({ id, latestCheck })), [{ id: active.id, latestCheck: recent }]);
});

test("a confirmed check updates status and stores only result fields without creating an incident", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  const attemptId = randomUUID();
  assert.equal(await repo.save(snapshot, attemptId, up, new AbortController().signal), "saved");
  assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: row.id } })).status, "UP");
  const result = await prisma.monitorCheck.findUniqueOrThrow({ where: { id: attemptId } });
  assert.deepEqual({ status: result.status, statusCode: result.statusCode, responseTime: result.responseTime,
    diagnostic: result.errorMessage, monitorId: result.monitorId },
  { status: "UP", statusCode: 200, responseTime: 12, diagnostic: null, monitorId: row.id });
  assert.equal(await prisma.incident.count({ where: { monitorId: row.id } }), 0);
});

test("a check insert failure rolls back the status update", async () => {
  const row = await fixture();
  const existing = await fixture();
  const attemptId = randomUUID();
  await prisma.monitorCheck.create({ data: { id: attemptId, monitorId: existing.id, status: "DOWN" } });
  const [snapshot] = await repo.candidates([row.id]);
  assert.equal(await repo.save(snapshot, attemptId, up, new AbortController().signal), "unconfirmed");
  assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: row.id } })).status, "PENDING");
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 0);
});

test("a lost commit acknowledgement is reconciled by stable attempt ID", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  let writes = 0;
  const transaction = new Proxy(prisma.$transaction.bind(prisma), {
    async apply(operation, thisArg, args) {
      writes++;
      await Reflect.apply(operation, thisArg, args);
      throw new Error("Synthetic lost commit acknowledgement");
    },
  });
  const wrapped = createCheckRepository({ monitor: prisma.monitor, monitorCheck: prisma.monitorCheck, $transaction: transaction });
  const attemptId = randomUUID();
  assert.equal(await wrapped.save(snapshot, attemptId, up, new AbortController().signal), "saved");
  assert.equal(writes, 1);
  assert.equal(await prisma.monitorCheck.count({ where: { id: attemptId, monitorId: row.id } }), 1);
});

test("a stale configuration snapshot is rejected by the database predicate", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  await updateMonitor(row.userId, row.id, { expectedStatus: 204 });
  assert.equal(await repo.save(snapshot, randomUUID(), up, new AbortController().signal), "stale");
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 0);
});

test("a restarted scheduler uses persisted history and starts one normal check when due", async () => {
  const row = await fixture();
  const latest = new Date("2025-01-01T01:00:00Z");
  await prisma.monitorCheck.create({ data: { monitorId: row.id, status: "UP", checkedAt: latest } });
  const clock = new TestClock(latest.getTime() + 50_000);
  const scans = [deferred<void>(), deferred<void>()];
  const saved = deferred<void>();
  let calls = 0;
  let scan = 0;
  const worker = new MonitoringScheduler({
    clock, changes: monitorChanges, policy: policy(row), report: () => undefined,
    transport: { check(method, outcome, signal) { calls++; return simulatedTransport.check(method, outcome, signal); } },
    repository: {
      ...repo,
      async candidates(ids) {
        const data = await repo.candidates(ids);
        scans[scan++].resolve();
        return data;
      },
      async save(...args) { const result = await repo.save(...args); saved.resolve(); return result; },
    },
  });
  try {
    worker.start();
    clock.advance(5000);
    await scans[0].promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 0);
    clock.advance(5000);
    await saved.promise;
    assert.equal(calls, 1);
    assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 2);
  } finally {
    await worker.stop();
  }
});

async function holdAttempt(row: Awaited<ReturnType<typeof fixture>>) {
  const clock = new TestClock();
  const started = deferred<AbortSignal>();
  const response = deferred<number>();
  const cancelled = deferred<void>();
  const scanComplete = deferred<void>();
  const transport: ControlledTransport = {
    check(_method, _fixture, signal) {
      started.resolve(signal);
      return response.promise;
    },
  };
  const worker = new MonitoringScheduler({
    clock, changes: monitorChanges, policy: policy(row), report: (event) => {
      if (event === "STALE_RESULT") cancelled.resolve();
    }, transport,
    repository: {
      ...repo,
      async save(...args) { const result = await repo.save(...args); scanComplete.resolve(); return result; },
    },
  });
  worker.start();
  clock.advance(5000);
  return { worker, signal: await started.promise, response, cancelled, scanComplete };
}

test("a check-setting edit and a disable/re-enable race cancel obsolete attempts", async () => {
  for (const mutate of [
    (row: Awaited<ReturnType<typeof fixture>>) => updateMonitor(row.userId, row.id, { timeout: 1200 }),
    async (row: Awaited<ReturnType<typeof fixture>>) => {
      await updateMonitor(row.userId, row.id, { isActive: false });
      await updateMonitor(row.userId, row.id, { isActive: true });
    },
  ]) {
    const row = await fixture();
    const attempt = await holdAttempt(row);
    try {
      await mutate(row);
      assert.equal(attempt.signal.aborted, true);
      attempt.response.resolve(200);
      await attempt.worker.stop();
      assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 0);
    } finally {
      attempt.response.resolve(200);
      await attempt.worker.stop();
    }
  }
});

test("monitor and account deletion leave no orphan check after an in-flight attempt", async () => {
  for (const deleteAccount of [false, true]) {
    const row = await fixture();
    const attempt = await holdAttempt(row);
    try {
      if (deleteAccount) await prisma.user.delete({ where: { id: row.userId } });
      else await deleteMonitor(row.userId, row.id);
      assert.equal(attempt.signal.aborted, !deleteAccount);
      attempt.response.resolve(200);
      // Direct account deletion has no in-process notification. Let the guarded commit reject it.
      if (deleteAccount) {
        await attempt.scanComplete.promise;
        await attempt.cancelled.promise;
      }
      await attempt.worker.stop();
      assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 0);
    } finally {
      attempt.response.resolve(200);
      await attempt.worker.stop();
    }
  }
});
