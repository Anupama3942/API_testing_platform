import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma } from "@prisma/client";
import prisma, { confirmationDatabase, database } from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import { simulatedTransport } from "../src/monitoring/check-runner";
import type { Candidate, CheckOutcome, ControlledTransport } from "../src/monitoring/contracts";
import { readDestinationPolicy } from "../src/monitoring/destination-policy";
import { databaseIdentity, ordinaryConfirmationDatabase } from "../src/monitoring/confirmation-database";
import type { ConfirmationDatabase } from "../src/monitoring/confirmation-database";
import { MonitorChanges, monitorChanges, MonitorWriteError } from "../src/monitoring/monitor-changes";
import { boundedTransaction, confirmMonitorTermination } from "../src/monitoring/monitor-transaction";
import { MonitoringScheduler } from "../src/monitoring/scheduler";
import { createShutdown } from "../src/monitoring/shutdown";
import { systemClock } from "../src/monitoring/contracts";
import { createMonitor, deleteMonitor, getMonitor, listMonitors, updateMonitor } from "../src/services/monitor.service";
import { deferred, flush, TestClock, waitForEvent } from "./monitoring-test-clock";

const owners: string[] = [];
const fixtureUrl = "https://service.test/health";
const repo = createCheckRepository(prisma, confirmationDatabase);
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
    { monitorId: active.id, status: "UP", source: "SIMULATED", checkedAt: new Date("2025-01-01T00:00:00Z") },
    { monitorId: active.id, status: "DOWN", source: "SIMULATED", checkedAt: recent },
  ] });
  const candidates = await repo.candidates([active.id, disabled.id]);
  assert.deepEqual(candidates.map(({ id, latestCheck }) => ({ id, latestCheck })), [{ id: active.id, latestCheck: recent }]);
});

test("a confirmed check updates status and stores only result fields without creating an incident", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  const attemptId = randomUUID();
  assert.equal(await repo.save(snapshot, attemptId, up, new AbortController().signal), "saved");
  const projection = await prisma.monitor.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(projection.status, "UP");
  assert.equal(projection.statusSource, "SIMULATED");
  const result = await prisma.monitorCheck.findUniqueOrThrow({ where: { id: attemptId } });
  assert.deepEqual({ status: result.status, source: result.source, statusCode: result.statusCode, responseTime: result.responseTime,
    diagnostic: result.errorMessage, monitorId: result.monitorId },
  { status: "UP", source: "SIMULATED", statusCode: 200, responseTime: 12, diagnostic: null, monitorId: row.id });
  assert.equal(await prisma.incident.count({ where: { monitorId: row.id } }), 0);
});

test("a check insert failure rolls back the status update", async () => {
  const row = await fixture();
  const existing = await fixture();
  const attemptId = randomUUID();
  await prisma.monitorCheck.create({ data: { id: attemptId, monitorId: existing.id, status: "DOWN" } });
  const [snapshot] = await repo.candidates([row.id]);
  await assert.rejects(repo.save(snapshot, attemptId, up, new AbortController().signal), { code: "P2002" });
  assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: row.id } })).status, "PENDING");
  assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: row.id } })).statusSource, "UNKNOWN");
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 0);
});

test("a lost commit acknowledgement is reconciled by stable attempt ID", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  let writes = 0;
  const transaction = new Proxy(prisma.$transaction.bind(prisma), {
    async apply(operation, thisArg, args) {
      const result = await Reflect.apply(operation, thisArg, args);
      if (writes++ === 0) throw new Error("Synthetic lost commit acknowledgement");
      return result;
    },
  });
  const wrapped = createCheckRepository({ $transaction: transaction }, confirmationDatabase);
  const attemptId = randomUUID();
  let identity: string | undefined;
  await assert.rejects(wrapped.save(snapshot, attemptId, up, new AbortController().signal),
    (error) => {
      assert.ok(error instanceof MonitorWriteError);
      assert.equal(error.code, "MONITOR_WRITE_UNCONFIRMED");
      identity = error.confirmationIdentity;
      assert.ok(identity);
      return true;
    });
  assert.equal(await wrapped.reconcile(snapshot, attemptId, identity), "saved");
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
  await prisma.monitorCheck.create({ data: { monitorId: row.id, status: "UP", source: "SIMULATED", checkedAt: latest } });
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
    await waitForEvent(scans[0].promise, "first persisted-history scan");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 0);
    clock.advance(5000);
    await waitForEvent(saved.promise, "new due check persistence");
    assert.equal(calls, 1);
    assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 2);
  } finally {
    await worker.stop();
  }
});

test("reconciliation does not accept the same monitor and attempt ID from a different source", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  const attemptId = randomUUID();
  await prisma.monitorCheck.create({ data: { id: attemptId, monitorId: row.id, status: "UP" } });
  const identity = await databaseIdentity((sql) => prisma.$queryRaw(sql));
  assert.ok(identity);
  assert.equal(await repo.reconcile(snapshot, attemptId, identity), undefined);
});

test("schedule uses simulated history and the live query excludes unknown and simulated outcomes", async () => {
  const row = await fixture();
  const empty = await fixture();
  const simulated = new Date("2025-01-01T00:00:00Z");
  const newer = new Date(simulated.getTime() + 3600_000);
  await prisma.monitorCheck.createMany({ data: [
    { monitorId: row.id, source: "SIMULATED", status: "DOWN", checkedAt: simulated, responseTime: 500 },
    { monitorId: row.id, status: "UP", checkedAt: newer, responseTime: 800 },
    { monitorId: row.id, source: "LIVE", status: "UP", checkedAt: newer, responseTime: 12 },
    { monitorId: row.id, source: "LIVE", status: "DOWN", checkedAt: newer, responseTime: 18 },
    { monitorId: empty.id, source: "SIMULATED", status: "UP", checkedAt: newer, responseTime: 500 },
  ] });
  // A monitor without simulated history is due even with newer other-source records.
  const otherSourceOnly = await fixture();
  await prisma.monitorCheck.create({ data: {
    monitorId: otherSourceOnly.id, status: "UP", source: "LIVE", checkedAt: newer,
  } });
  const candidates = await repo.candidates([row.id, otherSourceOnly.id]);
  assert.equal(candidates.find(({ id }) => id === row.id)?.latestCheck?.getTime(), simulated.getTime());
  assert.equal(candidates.find(({ id }) => id === otherSourceOnly.id)?.latestCheck, null);

  const live = { monitorId: row.id, source: "LIVE" } as const;
  assert.equal(await prisma.monitorCheck.count({ where: live }), 2);
  assert.equal(await prisma.monitorCheck.count({ where: { ...live, status: "UP" } }), 1);
  const latency = await prisma.monitorCheck.aggregate({ where: live, _avg: { responseTime: true } });
  assert.equal(latency._avg.responseTime, 15);
  const noLive = await prisma.monitorCheck.aggregate({
    where: { ...live, monitorId: empty.id }, _count: true, _avg: { responseTime: true },
  });
  assert.deepEqual(noLive, { _avg: { responseTime: null }, _count: 0 });
});

test("status-preserving edits retain the source and a configuration reset clears it", async () => {
  const row = await fixture();
  const [snapshot] = await repo.candidates([row.id]);
  assert.equal(await repo.save(snapshot, randomUUID(), up, new AbortController().signal), "saved");
  const retained = await updateMonitor(row.userId, row.id, { name: "Renamed", interval: 120, isActive: false });
  assert.equal(retained.statusSource, "SIMULATED");
  assert.equal(retained.status, "UP");
  const reset = await updateMonitor(row.userId, row.id, { expectedStatus: 204 });
  assert.equal(reset.statusSource, "UNKNOWN");
  assert.equal(reset.status, "PENDING");
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id, source: "SIMULATED" } }), 1);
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
  try {
    return { worker, signal: await waitForEvent(started.promise, "fixture transport start"), response, cancelled, scanComplete };
  } catch (error) {
    response.resolve(200);
    await worker.stop();
    throw error;
  }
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
        await waitForEvent(attempt.scanComplete.promise, "account deletion guarded save");
        await waitForEvent(attempt.cancelled.promise, "account deletion stale result diagnostic");
      }
      await attempt.worker.stop();
      assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id } }), 0);
    } finally {
      attempt.response.resolve(200);
      await attempt.worker.stop();
    }
  }
});

test("ownership is rejected before waiting and off mode bypasses the processing gate", async () => {
  const row = await fixture();
  const other = await fixture();
  const held = deferred<void>();
  const previous = monitorChanges.enabled;
  const active = monitorChanges.exclusive(row.id, () => held.promise);
  try {
    monitorChanges.enabled = true;
    await assert.rejects(updateMonitor(other.userId, row.id, { name: "Unauthorised" }), { code: "P2025" });
    await assert.rejects(deleteMonitor(other.userId, row.id), { code: "P2025" });
    monitorChanges.enabled = false;
    assert.equal((await updateMonitor(row.userId, row.id, { name: "Off mode edit" })).name, "Off mode edit");
  } finally {
    monitorChanges.enabled = previous;
    held.resolve();
    await active;
  }
});

test("PostgreSQL terminates a locked write, which stays quarantined until a database fence is acquired", async () => {
  const row = await fixture();
  const held = deferred<void>();
  const locked = deferred<void>();
  const previous = monitorChanges.enabled;
  const blocking = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM monitors WHERE id = ${row.id}::uuid FOR UPDATE`;
    locked.resolve();
    await waitForEvent(held.promise, "release row-lock fixture", 3000);
  }, { timeout: 4000 });
  try {
    monitorChanges.enabled = true;
    await waitForEvent(locked.promise, "fixture row lock");
    const write = assert.rejects(updateMonitor(row.userId, row.id, { name: "Blocked edit" }),
      { code: "MONITOR_WRITE_UNCONFIRMED" });
    await waitForEvent(write, "PostgreSQL lock timeout", 1400);
    assert.equal(monitorChanges.isQuarantined(row.id), true);
    await assert.rejects(updateMonitor(row.userId, row.id, { name: "No overlapping edit" }), { code: "MONITOR_BUSY" });
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: row.id } })).name, row.name);
    await monitorChanges.reconcile();
    assert.equal(monitorChanges.isQuarantined(row.id), false);
    held.resolve();
    await blocking;
    assert.equal((await updateMonitor(row.userId, row.id, { name: "Deliberate retry" })).name, "Deliberate retry");
  } finally {
    held.resolve();
    await blocking;
    await monitorChanges.reconcile();
    monitorChanges.enabled = previous;
  }
});

test("database fencing cannot release protection while the previous session can still write", async () => {
  const row = await fixture();
  const identity = await databaseIdentity((sql) => prisma.$queryRaw(sql));
  const held = deferred<void>();
  const locked = deferred<void>();
  const blocking = boundedTransaction(prisma, async (tx) => {
    const key = `monitor-write:${row.id}`;
    await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
    locked.resolve();
    await waitForEvent(held.promise, "release advisory-lock fixture");
  });
  try {
    await waitForEvent(locked.promise, "fixture advisory lock");
    await assert.rejects(monitorChanges.exclusive(row.id, async () => {
      throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED",
        async () => await confirmMonitorTermination(confirmationDatabase, identity, row.id, async () => true) === true);
    }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    await monitorChanges.reconcile();
    assert.equal(monitorChanges.isQuarantined(row.id), true);
    held.resolve();
    await blocking;
    await monitorChanges.reconcile();
    assert.equal(monitorChanges.isQuarantined(row.id), false);
  } finally {
    held.resolve();
    await blocking;
    await monitorChanges.reconcile();
  }
});

for (const operation of ["create", "update", "delete"] as const) {
  test(`off-mode ${operation} remains protected across a lost acknowledgement and unsettled commit`, async () => {
    const row = await fixture();
    const other = await fixture();
    const reachedWrite = deferred<void>();
    const allowCommit = deferred<void>();
    const original = database.$transaction;
    const enabled = monitorChanges.enabled;
    const query = { page: 1, limit: 10 };
    const create = () => createMonitor(row.userId, {
      name: "Ambiguous create", url: fixtureUrl, method: "GET", interval: 60,
      timeout: 5000, expectedStatus: 200, isActive: false,
    });
    const write = operation === "create" ? create : operation === "update"
      ? () => updateMonitor(row.userId, row.id, { name: "Committed once" })
      : () => deleteMonitor(row.userId, row.id);
    let transactions = 0;
    let shadow: Promise<unknown> | undefined;
    try {
      monitorChanges.enabled = false;
      database.$transaction = async (callback, options) => {
        if (++transactions !== (operation === "create" ? 1 : 2)) return original(callback, options);
        // Lose the acknowledgement while the genuine PostgreSQL transaction still owns both fences.
        shadow = original(async (tx) => {
          const result = await callback(tx);
          reachedWrite.resolve();
          await waitForEvent(allowCommit.promise, "release ambiguous fixture write", 1300);
          return result;
        }, options);
        await waitForEvent(Promise.race([reachedWrite.promise, shadow.then(() => {
          throw new Error("Fixture write ended before the acknowledgement was lost");
        })]), "off-mode write dispatch");
        throw new Error("Fixture lost acknowledgement");
      };
      await assert.rejects(write(), { code: "MONITOR_WRITE_UNCONFIRMED" });
      database.$transaction = original;
      await assert.rejects(listMonitors(row.userId, query), { code: "MONITOR_WRITE_UNCONFIRMED" });
      if (operation !== "create") {
        await assert.rejects(getMonitor(row.userId, row.id), { code: "MONITOR_WRITE_UNCONFIRMED" });
      }
      await assert.rejects(write(), { code: "MONITOR_BUSY" });
      await assert.rejects(getMonitor(other.userId, row.id), { code: "P2025" });
      await assert.rejects(updateMonitor(row.userId, other.id, { name: "Not owned" }), { code: "P2025" });
      await assert.rejects(deleteMonitor(row.userId, other.id), { code: "P2025" });
      assert.equal((await listMonitors(other.userId, query)).pagination.total, 1);
      allowCommit.resolve();
      await shadow;
      await monitorChanges.reconcile(true);
      const visible = (await listMonitors(row.userId, query)).monitors;
      if (operation === "create") assert.equal(visible.filter(({ name }) => name === "Ambiguous create").length, 1);
      if (operation === "update") assert.equal(visible.find(({ id }) => id === row.id)?.name, "Committed once");
      if (operation === "delete") assert.equal(visible.some(({ id }) => id === row.id), false);
    } finally {
      database.$transaction = original;
      allowCommit.resolve();
      try {
        await shadow;
      } finally {
        await monitorChanges.reconcile(true);
        monitorChanges.enabled = enabled;
      }
    }
  });
}

test("off-mode reads and writes honor a database fence with no process-local quarantine", async () => {
  const row = await fixture();
  const held = deferred<void>();
  const locked = deferred<void>();
  const prior = monitorChanges.enabled;
  const earlierSession = prisma.$transaction(async (tx) => {
    const ownerKey = `monitor-owner:${row.userId}`;
    const resourceKey = `monitor-write:${row.id}`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtextextended(${ownerKey}, 0))`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${resourceKey}, 0))`;
    locked.resolve();
    await waitForEvent(held.promise, "release prior database session", 3000);
  }, { timeout: 3500 });
  try {
    monitorChanges.enabled = false;
    await waitForEvent(locked.promise, "prior database session took write fences");
    assert.equal(monitorChanges.isQuarantined(row.id), false);
    await assert.rejects(getMonitor(row.userId, row.id), { code: "MONITOR_BUSY" });
    await assert.rejects(listMonitors(row.userId, { page: 1, limit: 10 }), { code: "MONITOR_BUSY" });
    await assert.rejects(updateMonitor(row.userId, row.id, { name: "Must not start" }), { code: "MONITOR_BUSY" });
  } finally {
    held.resolve();
    await earlierSession;
    monitorChanges.enabled = prior;
  }
});

test("a list waiting behind the owner fence reads the settled commit, including its count", async () => {
  const row = await fixture();
  const prior = database.$transaction;
  const held = deferred<void>();
  const changed = deferred<void>();
  const readerPid = deferred<number>();
  const stopPolling = new AbortController();
  const earlierSession = prisma.$transaction(async (tx) => {
    const ownerKey = `monitor-owner:${row.userId}`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${ownerKey}, 0))`;
    await tx.monitor.create({ data: { userId: row.userId, name: "Settled under fence", url: fixtureUrl } });
    changed.resolve();
    await waitForEvent(held.promise, "release owner fence");
  });
  let listing: ReturnType<typeof listMonitors> | undefined;
  try {
    await waitForEvent(changed.promise, "write visible only to its transaction");
    database.$transaction = (callback, options) => prior(async (tx) => {
      const [session] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      readerPid.resolve(session.pid);
      return callback(tx);
    }, options);
    listing = listMonitors(row.userId, { page: 1, limit: 10 });
    const pid = await waitForEvent(readerPid.promise, "listing database session");
    const waiting = (async () => {
      for (;;) {
        const [lock] = await prisma.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory' AND NOT granted) AS waiting`;
        if (lock.waiting) return;
        await delay(5, undefined, { signal: stopPolling.signal });
      }
    })();
    await waitForEvent(Promise.race([waiting, listing.then(() => assert.fail("Listing returned before the write ended"))]),
      "listing is waiting for the database fence");
    held.resolve();
    await earlierSession;
    const result = await listing;
    assert.equal(result.pagination.total, 2);
    assert.ok(result.monitors.some(({ name }) => name === "Settled under fence"));
  } finally {
    database.$transaction = prior;
    stopPolling.abort();
    held.resolve();
    await Promise.allSettled([earlierSession, listing]);
  }
});

test("off-mode recovery reclaims full capacity using PostgreSQL fences when database access returns", async () => {
  const first = await fixture();
  const second = await fixture();
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const scopes = Array.from({ length: 20 }, (_, n) => ({
    id: randomUUID(), ownerId: n % 2 === 0 ? first.userId : second.userId,
  }));
  await prisma.monitor.createMany({
    data: scopes.map(({ id, ownerId }) => ({
      id, userId: ownerId, name: "Quarantined fixture", url: fixtureUrl,
    })),
  });
  let available = false;
  const identity = await databaseIdentity((sql) => prisma.$queryRaw(sql));
  const databaseAfterOutage: ConfirmationDatabase = {
    confirm: (expected, read) => available ? confirmationDatabase.confirm(expected, read) : Promise.resolve(undefined),
  };
  const observed = Array.from({ length: 21 }, () => deferred<void>());
  let checks = 0;
  let dispatched = 0;
  changes.startMutationRecovery();
  try {
    for (const scope of scopes) {
      await assert.rejects(changes.mutate(scope, undefined, async () => {
        dispatched++;
        throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
          try {
            return (await confirmMonitorTermination(databaseAfterOutage, identity, scope.id, async (query) => {
              const [row] = await query<{ id: string }>(Prisma.sql`
                SELECT id FROM monitors WHERE id = ${scope.id}::uuid AND "userId" = ${scope.ownerId}::uuid`);
              return row?.id === scope.id;
            }, scope)) === true;
          } finally {
            observed[checks++].resolve();
          }
        });
      }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    }
    const unrelated = { id: randomUUID(), ownerId: randomUUID() };
    await assert.rejects(changes.mutate(unrelated, undefined, async () => assert.fail()), { code: "MONITOR_BUSY" });
    clock.advance(0);
    await waitForEvent(observed[0].promise, "failed background confirmation during outage");
    await flush();
    assert.equal(scopes.every(({ id }) => changes.isQuarantined(id)), true);

    available = true;
    for (let n = 1; n < observed.length; n++) {
      clock.advance(250);
      await waitForEvent(observed[n].promise, `PostgreSQL confirmation ${n}`);
      await flush();
    }
    assert.equal(changes.enabled, false);
    assert.equal(changes.hasQuarantine, false);
    assert.equal(dispatched, 20);
    assert.equal(await changes.mutate(unrelated, undefined, async () => "admitted"), "admitted");
  } finally {
    changes.stopMutations();
    await changes.drainMutations();
  }
});

async function confirmationRelay() {
  const url = new URL(process.env.DATABASE_URL!);
  const upstreamHost = url.hostname.replace(/^\[|\]$/g, "");
  const upstreamPort = Number(url.port || 5432);
  const sessions = new Set<Socket>();
  let idle = Promise.resolve();
  let drained: (() => void) | undefined;
  let peak = 0;
  let stall = false;
  let stalled = deferred<void>();
  let released = deferred<void>();
  const relay = createServer((client) => {
    const upstream = connect(upstreamPort, upstreamHost);
    const block = stall;
    if (sessions.size === 0) idle = new Promise<void>((resolve) => { drained = resolve; });
    sessions.add(client);
    peak = Math.max(peak, sessions.size);
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("data", (chunk: Buffer) => {
      if (block && chunk.includes("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")) {
        upstream.unpipe(client);
        upstream.pause();
        stalled.resolve();
      }
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.once("close", () => {
      sessions.delete(client);
      if (!sessions.size) drained?.();
      upstream.destroy();
      released.resolve();
    });
  });
  const listening = once(relay, "listening");
  relay.listen(0, "127.0.0.1");
  await waitForEvent(listening, "confirmation relay is listening");
  const address = relay.address();
  assert.ok(address && typeof address === "object");
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  url.searchParams.set("sslmode", "disable");
  return {
    database: ordinaryConfirmationDatabase(url.href),
    plan(block: boolean) {
      stall = block;
      stalled = deferred<void>();
      released = deferred<void>();
      return { stalled: stalled.promise, released: released.promise };
    },
    get openSessions() { return sessions.size; },
    get peakSessions() { return peak; },
    waitForIdle: () => waitForEvent(idle, "confirmation relay released every connection"),
    async close() {
      for (const client of sessions) client.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    },
  };
}

test("stalled recovery reclaims every socket and rotates to a healthy owner without replay", async (t) => {
  const rows = [await fixture(), await fixture()].sort((left, right) => left.userId.localeCompare(right.userId));
  const [stalled, healthy] = rows;
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const relay = await confirmationRelay();
  const events = Array.from({ length: 5 }, () => deferred<string>());
  let check = 0;
  let writes = 0;
  const stalledTimings: number[] = [];
  const identity = await databaseIdentity((sql) => prisma.$queryRaw(sql));
  assert.ok(identity);
  try {
    for (const { id, userId: ownerId } of rows) {
      await assert.rejects(changes.mutate({ id, ownerId }, undefined, async () => {
        writes++;
        await prisma.monitor.update({ where: { id, userId: ownerId }, data: { name: "Committed once" } });
        throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
          const slot = check++;
          try {
            return (await confirmMonitorTermination(relay.database, identity, id, async (query) => {
              const [row] = await query<{ name: string }>(Prisma.sql`
                SELECT name FROM monitors WHERE id = ${id}::uuid AND "userId" = ${ownerId}::uuid`);
              return row?.name === "Committed once";
            }, { ownerId })) === true;
          } finally {
            events[slot].resolve(id);
          }
        });
      }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    }
    changes.startMutationRecovery();
    const steps = [
      { after: 0, stall: true, id: stalled.id },
      { after: 250, stall: false, id: healthy.id },
      { after: 250, stall: true, id: stalled.id },
      { after: 1000, stall: true, id: stalled.id },
      { after: 2000, stall: false, id: stalled.id },
    ];
    for (const [index, step] of steps.entries()) {
      const socket = relay.plan(step.stall);
      const started = performance.now();
      clock.advance(step.after);
      if (step.stall) await waitForEvent(socket.stalled, "relay withheld a real PostgreSQL transaction response");
      assert.equal(await waitForEvent(events[index].promise, "bounded confirmation", 1750), step.id);
      await waitForEvent(socket.released, "confirmation closed its TCP socket");
      await flush();
      assert.equal(relay.openSessions, 0);
      assert.equal(changes.isQuarantined(stalled.id), index < steps.length - 1);
      assert.equal(changes.isQuarantined(healthy.id), index === 0);
      if (step.stall) {
        const elapsed = Math.round(performance.now() - started);
        assert.ok(elapsed >= 1000, "confirmation waited for its transport deadline");
        stalledTimings.push(elapsed);
      }
    }
    assert.equal(writes, 2);
    assert.equal(changes.hasQuarantine, false);
    assert.equal(changes.enabled, false);
    t.diagnostic(`Stalled confirmations closed in ${stalledTimings.join(", ")} ms. No open relay sessions remained.`);
  } finally {
    changes.stopMutations();
    await relay.close();
    await changes.drainMutations();
  }
});

test("shutdown drains a stalled confirmation and reports unresolved quarantine", async () => {
  const { id, userId: ownerId } = await fixture();
  const changes = new MonitorChanges();
  const relay = await confirmationRelay();
  const identity = await databaseIdentity((sql) => prisma.$queryRaw(sql));
  assert.ok(identity);
  const reported: string[] = [];
  let writes = 0;
  let disconnects = 0;
  try {
    await assert.rejects(changes.mutate({ id, ownerId }, undefined, async () => {
      writes++;
      throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () =>
        (await confirmMonitorTermination(relay.database, identity, id, async () => true, { ownerId })) === true);
    }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    const socket = relay.plan(true);
    changes.startMutationRecovery();
    await waitForEvent(socket.stalled, "background socket stalled before shutdown");
    const shutdown = createShutdown({
      stopMutations: () => changes.stopMutations(),
      stopWorker: async () => {},
      closeHttp: () => changes.drainMutations(),
      confirmTransactions: async () => { await changes.reconcile(true); return !changes.hasQuarantine; },
      forceHttp: () => {},
      disconnect: async () => { disconnects++; },
      report: (diagnostic) => reported.push(diagnostic),
    }, systemClock);
    assert.equal(await waitForEvent(shutdown(), "shutdown reports unconfirmed work", 3500), false);
    assert.deepEqual(reported, ["SHUTDOWN_UNCONFIRMED"]);
    await relay.waitForIdle();
    assert.equal(relay.openSessions, 0);
    assert.equal(changes.isQuarantined(id), true);
    assert.equal(disconnects, 0);
    assert.equal(writes, 1);
    relay.plan(false);
    await changes.reconcile(true);
    assert.equal(changes.hasQuarantine, false);
  } finally {
    changes.stopMutations();
    await relay.close();
    await changes.drainMutations();
  }
});

test("concurrent stalls cannot exceed dedicated connection capacity", async () => {
  const relay = await confirmationRelay();
  const identity = await databaseIdentity((sql) => prisma.$queryRaw(sql));
  assert.ok(identity);
  try {
    const socket = relay.plan(true);
    const attempts = Array.from({ length: 30 }, () =>
      relay.database.confirm(identity, async () => assert.fail("a blocked database returned an authoritative result")));
    await waitForEvent(socket.stalled, "the capacity check reached PostgreSQL");
    const results = await waitForEvent(Promise.all(attempts), "bounded concurrent confirmations", 2400);
    assert.ok(results.every((result) => result === undefined));
    await relay.waitForIdle();
    assert.equal(relay.peakSessions, 4);
    assert.equal(relay.openSessions, 0);
    relay.plan(false);
    assert.equal(await relay.database.confirm(identity, async () => true), true);
    await relay.waitForIdle();
  } finally {
    await relay.close();
  }
});
