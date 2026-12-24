import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { TestContext } from "node:test";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import { Client } from "pg";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import prisma, { confirmationDatabase, database } from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import { simulatedTransport } from "../src/monitoring/check-runner";
import type { Candidate, CheckOutcome, ControlledTransport, DispatchScope } from "../src/monitoring/contracts";
import { readDestinationPolicy } from "../src/monitoring/destination-policy";
import { createDispatchAuthorization } from "../src/monitoring/dispatch-authorization";
import { LIVE_TIMEOUT_MS, readLivePolicy } from "../src/monitoring/live-destination-policy";
import { createLiveTransport } from "../src/monitoring/live-transport";
import { databaseIdentity, ordinaryConfirmationDatabase } from "../src/monitoring/confirmation-database";
import type { ConfirmationDatabase } from "../src/monitoring/confirmation-database";
import { MonitorChanges, monitorChanges, MonitorWriteError } from "../src/monitoring/monitor-changes";
import { boundedTransaction, confirmMonitorTermination } from "../src/monitoring/monitor-transaction";
import { MonitoringScheduler } from "../src/monitoring/scheduler";
import { createShutdown } from "../src/monitoring/shutdown";
import { systemClock } from "../src/monitoring/contracts";
import { createMonitor, deleteMonitor, getMonitor, listMonitors, updateMonitor } from "../src/services/monitor.service";
import { fixtureAddress, liveFixture } from "./live-monitoring-fixture";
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

function livePolicy(row: Pick<Candidate, "id" | "userId" | "url" | "method">) {
  const result = readLivePolicy({
    MONITORING_LIVE_EGRESS: "restricted", MONITORING_LIVE_GRANTS_JSON: JSON.stringify([{
      monitorId: row.id, userId: row.userId, url: row.url, method: row.method, addresses: [fixtureAddress],
    }]),
  });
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

test("the live scheduler persists only live provenance and reads only its own scheduling history", async () => {
  const configured = await fixture();
  const row = await updateMonitor(configured.userId, configured.id, {
    url: "https://api.fixture.example.org/health", method: "HEAD", expectedStatus: 204, timeout: 30_000,
  });
  const other = await fixture();
  const clock = new TestClock();
  const earlier = new Date(clock.wallTime() - 1000);
  const latestOther = new Date(clock.wallTime() + 1000);
  await prisma.monitorCheck.createMany({ data: [
    { monitorId: row.id, source: "SIMULATED", status: "UP", checkedAt: latestOther, responseTime: 800 },
    { monitorId: row.id, source: "UNKNOWN", status: "DOWN", checkedAt: earlier, responseTime: 900 },
  ] });
  const live = createCheckRepository(prisma, confirmationDatabase, "LIVE");
  const entries = await live.candidates([row.id]);
  assert.equal(entries[0].latestCheck, null);
  const approval = livePolicy(row);
  const complete = deferred<string>();
  const network = liveFixture({ beforeHeaders: async () => { clock.advance(7); } });
  // The fixture resolver checks the fixture hostname and never opens a real network connection.
  const liveTransport = createLiveTransport(approval, network.network);
  let calls = 0;
  const worker = new MonitoringScheduler({
    clock, changes: monitorChanges, policy: approval, maximumTimeout: LIVE_TIMEOUT_MS, report: () => {},
    transport: { async check(method, identity, signal, execution) {
      calls++;
      assert.equal(method, "HEAD");
      assert.equal(identity.userId, row.userId);
      return liveTransport.check(method, identity, signal, execution);
    } },
    repository: {
      ...live,
      async save(...args) {
        const result = await live.save(...args);
        assert.equal(result, "saved");
        complete.resolve(args[1]);
        return result;
      },
    },
  });
  try {
    worker.start();
    clock.advance(5000);
    const checkId = await waitForEvent(complete.promise, "persist admitted live result");
    const stored = await getMonitor(row.userId, row.id);
    assert.equal(stored.status, "UP");
    assert.equal(stored.statusSource, "LIVE");
    await assert.rejects(getMonitor(other.userId, row.id), { code: "P2025" });
    const check = await prisma.monitorCheck.findUniqueOrThrow({ where: { id: checkId } });
    assert.equal(check.source, "LIVE");
    assert.equal(check.statusCode, 204);
    assert.equal(check.responseTime, 7);
    assert.equal((await live.candidates([row.id]))[0].latestCheck?.getTime(), check.checkedAt.getTime());
    assert.equal((await repo.candidates([row.id]))[0].latestCheck?.getTime(), latestOther.getTime());
    const scoped = { monitorId: row.id, source: "LIVE" } as const;
    assert.equal(await prisma.monitorCheck.count({ where: { ...scoped, status: "UP" } }), 1);
    assert.deepEqual(await prisma.monitorCheck.aggregate({ where: scoped, _count: true, _avg: { responseTime: true } }),
      { _count: 1, _avg: { responseTime: 7 } });
    assert.equal(await prisma.incident.count({ where: { monitorId: row.id } }), 0);
    assert.equal(calls, 1);
  } finally {
    await worker.stop();
  }
});

async function dispatchFixture(options: Parameters<typeof liveFixture>[0] = {}, clock = new TestClock()) {
  const created = await fixture();
  const row = await prisma.monitor.update({
    where: { id: created.id },
    data: { url: "https://api.fixture.example.org/health", expectedStatus: 204, timeout: 5000 },
  });
  const policy = livePolicy(row);
  const repository = createCheckRepository(prisma, confirmationDatabase, "LIVE", clock);
  const network = liveFixture(options);
  const denial = deferred<void>();
  const stale = deferred<void>();
  const changes = new MonitorChanges(clock);
  const worker = new MonitoringScheduler({
    clock, changes, policy, transport: createLiveTransport(policy, network.network), repository,
    report: (category) => {
      if (category === "DESTINATION_DENIED") denial.resolve();
      if (category === "STALE_RESULT") stale.resolve();
    },
  });
  const assertNoLive = async () => {
    assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id, source: "LIVE" } }), 0);
  };
  return { row, policy, repository, network, clock, worker, denial, stale, changes, assertNoLive };
}

function scopeFor(candidate: Candidate, grant: object = {}): DispatchScope {
  const { id, userId, url, method } = candidate;
  return { attemptId: randomUUID(), target: { id, userId, url, method }, grant };
}

const revocations = [
  { name: "account deletion during DNS", phase: "dns",
    change: (_id: string, userId: string) => prisma.user.delete({ where: { id: userId } }) },
  { name: "account deletion during TLS", phase: "tls",
    change: (_id: string, userId: string) => prisma.user.delete({ where: { id: userId } }) },
  { name: "monitor deletion during TLS", phase: "tls",
    change: (id: string) => prisma.monitor.delete({ where: { id } }) },
  { name: "monitor disabling during TLS", phase: "tls",
    change: (id: string) => prisma.monitor.update({ where: { id }, data: { isActive: false } }) },
  { name: "monitor configuration change during TLS", phase: "tls",
    change: (id: string) => prisma.monitor.update({ where: { id }, data: { interval: 120 } }) },
] as const;

for (const { name, phase, change } of revocations) {
  test(`live dispatch denies ${name} even without process-local invalidation`, async () => {
    const release = deferred<void>();
    const x = await dispatchFixture(phase === "dns"
      ? { beforeDns: () => release.promise } : { beforeTls: () => release.promise });
    try {
      x.worker.start();
      x.clock.advance(5000);
      await waitForEvent(phase === "dns" ? x.network.resolving.promise : x.network.connecting.promise, name);
      await change(x.row.id, x.row.userId);
      release.resolve();
      await waitForEvent(x.denial.promise, "authoritative dispatch denial");
      assert.equal(x.network.requests.length, 0);
      assert.equal(x.network.closures, 1);
      await x.assertNoLive();
    } finally {
      release.resolve();
      await x.worker.stop();
    }
  });
}

test("an uncommitted account revocation at dispatch denies without waiting for the writer", async () => {
  const tls = deferred<void>();
  const revoking = deferred<void>();
  const commit = deferred<void>();
  const x = await dispatchFixture({ beforeTls: () => tls.promise });
  let deletion: Promise<unknown> | undefined;
  try {
    x.worker.start();
    x.clock.advance(5000);
    await waitForEvent(x.network.connecting.promise, "connection before concurrent account deletion");
    deletion = prisma.$transaction(async (tx) => {
      await tx.user.delete({ where: { id: x.row.userId } });
      revoking.resolve();
      await waitForEvent(commit.promise, "release revocation transaction");
    });
    void deletion.catch(() => {});
    await waitForEvent(revoking.promise, "uncommitted account deletion");
    tls.resolve();
    await waitForEvent(x.denial.promise, "account lock prevents dispatch");
    assert.equal(x.network.requests.length, 0);
    assert.equal(x.network.closures, 1);
  } finally {
    tls.resolve();
    commit.resolve();
    try { await deletion; } finally { await x.worker.stop(); }
  }
  await x.assertNoLive();
});

test("a committed permit can submit once after out-of-band revocation and discards the stale result", async () => {
  const resume = deferred<void>();
  const respond = deferred<void>();
  const authorized = deferred<void>();
  const x = await dispatchFixture({ beforeHeaders: () => respond.promise });
  let authorityAvailable = true;
  let authorizations = 0;
  const guardedRepository = createCheckRepository({
    $transaction(operation, options) {
      authorizations++;
      return authorityAvailable ? prisma.$transaction(operation, options) : Promise.reject(new Error("fixture authority unavailable"));
    },
  }, confirmationDatabase, "LIVE", x.clock);
  const guard = guardedRepository.dispatchAuthorization!;
  x.repository.dispatchAuthorization = {
    ...guard,
    async authorize(...args) {
      const permit = await guard.authorize(...args);
      authorized.resolve();
      await resume.promise;
      return permit;
    },
  };
  try {
    x.worker.start();
    x.clock.advance(5000);
    await waitForEvent(authorized.promise, "permit issued after database acknowledgement");
    assert.equal(x.network.requests.length, 0);
    assert.equal((await prisma.$queryRaw<unknown[]>`SELECT id FROM users WHERE id = ${x.row.userId}::uuid FOR UPDATE NOWAIT`).length, 1);
    assert.equal((await prisma.$queryRaw<unknown[]>`SELECT id FROM monitors WHERE id = ${x.row.id}::uuid FOR UPDATE NOWAIT`).length, 1);
    authorityAvailable = false;
    await prisma.user.delete({ where: { id: x.row.userId } });
    resume.resolve();
    await waitForEvent(x.network.requested.promise, "previously authorized request submitted within its window");
    respond.resolve();
    await waitForEvent(x.stale.promise, "revocation still fences result persistence");
    assert.equal(x.network.requests.length, 1);
    assert.equal(authorizations, 1);
    await x.assertNoLive();
  } finally {
    resume.resolve();
    respond.resolve();
    await x.worker.stop();
  }
  assert.equal(x.network.closures, 1);
});

test("dispatch permits bind account, monitor, endpoint, method, grant, configuration and execution", async () => {
  const x = await dispatchFixture();
  const [candidate] = await x.repository.candidates([x.row.id]);
  const guard = x.repository.dispatchAuthorization!;
  const grant = x.policy.authorize(candidate)!;
  const signal = new AbortController().signal;
  const denied = { message: "DESTINATION_DENIED" };
  const issue = (scope: DispatchScope) => guard.authorize(candidate, scope, signal, () => {});
  const mismatches: Array<(scope: DispatchScope) => DispatchScope> = [
    (scope) => ({ ...scope, attemptId: randomUUID() }),
    (scope) => ({ ...scope, grant: { ...grant } }),
    (scope) => ({ ...scope, target: { ...scope.target, id: randomUUID() } }),
    (scope) => ({ ...scope, target: { ...scope.target, userId: randomUUID() } }),
    (scope) => ({ ...scope, target: { ...scope.target, url: `${scope.target.url}/different` } }),
    (scope) => ({ ...scope, target: { ...scope.target, method: "HEAD" } }),
  ];
  for (const mismatch of mismatches) {
    const scope = scopeFor(candidate, grant);
    const permit = await issue(scope);
    assert.throws(() => permit.consume(mismatch(scope)), denied);
    assert.throws(() => permit.consume(scope), denied);
  }
  const scope = scopeFor(candidate, grant);
  const permit = await issue(scope);
  permit.consume(scope);
  assert.throws(() => permit.consume(scope), denied);

  const edited = scopeFor(candidate, grant);
  const obsolete = await issue(edited);
  candidate.interval += 60;
  assert.throws(() => obsolete.consume(edited), denied);
});

test("the 750 ms permit budget includes time spent acquiring and querying the database", async () => {
  const row = await fixture();
  const [candidate] = await createCheckRepository(prisma, confirmationDatabase, "LIVE").candidates([row.id]);
  const clock = new TestClock();
  let elapsedInDatabase = 600;
  const guard = createDispatchAuthorization({
    async $transaction(operation, options) {
      const result = await prisma.$transaction(operation, options);
      clock.advance(elapsedInDatabase);
      return result;
    },
  }, ({ id }) => ({ id }), clock);
  const signal = new AbortController().signal;
  const issue = (scope: DispatchScope) => guard.authorize(candidate, scope, signal, () => {});
  const fresh = scopeFor(candidate);
  const valid = await issue(fresh);
  clock.advance(149);
  valid.consume(fresh);

  const old = scopeFor(candidate);
  const expired = await issue(old);
  clock.advance(150);
  assert.throws(() => expired.consume(old), { message: "DESTINATION_DENIED" });
  elapsedInDatabase = 750;
  await assert.rejects(issue(scopeFor(candidate)), { message: "DESTINATION_DENIED" });
});

test("an issued permit is unusable after expiration, local invalidation or shutdown", async () => {
  for (const action of ["invalidate", "shutdown", "expire"] as const) {
    const authorized = deferred<void>();
    const resume = deferred<void>();
    const x = await dispatchFixture();
    const guard = x.repository.dispatchAuthorization!;
    x.repository.dispatchAuthorization = {
      ...guard,
      async authorize(...args) {
        const permit = await guard.authorize(...args);
        authorized.resolve();
        await resume.promise;
        return permit;
      },
    };
    try {
      x.worker.start();
      x.clock.advance(5000);
      await waitForEvent(authorized.promise, `issued permit before ${action}`);
      if (action === "invalidate") x.changes.invalidate(x.row.id);
      if (action === "expire") x.clock.advance(750);
      const stopping = action === "shutdown" ? x.worker.stop() : undefined;
      resume.resolve();
      if (stopping) await waitForEvent(stopping, "shutdown drains the cancelled attempt");
      if (action === "expire") await waitForEvent(x.denial.promise, "expired permit is denied");
      await waitForEvent(x.network.closed.promise, "prepared socket closed");
      assert.equal(x.network.requests.length, 0);
      assert.equal(x.network.closures, 1);
      await x.assertNoLive();
    } finally {
      resume.resolve();
      await x.worker.stop();
    }
  }
});

test("invalidation and shutdown cancel readying connections without dispatching or writing LIVE rows", async () => {
  for (const action of ["invalidate", "shutdown"] as const) {
    const tls = deferred<void>();
    const x = await dispatchFixture({ beforeTls: () => tls.promise });
    try {
      x.worker.start();
      x.clock.advance(5000);
      await waitForEvent(x.network.connecting.promise, `mock TLS before ${action}`);
      if (action === "invalidate") {
        x.changes.invalidate(x.row.id);
        await waitForEvent(x.network.closed.promise, "invalidation closes the prepared socket");
      } else {
        await waitForEvent(x.worker.stop(), "shutdown closes the prepared socket");
      }
      assert.equal(x.network.requests.length, 0);
      assert.equal(x.network.closures, 1);
      await x.assertNoLive();
    } finally {
      tls.resolve();
      await x.worker.stop();
    }
  }
});

test("timed-out dispatch authorizations hold a bounded number of slots until the database settles", async () => {
  const row = await fixture();
  const [candidate] = await createCheckRepository(prisma, confirmationDatabase, "LIVE").candidates([row.id]);
  const clock = new TestClock();
  const resume = deferred<void>();
  let transactions = 0;
  const guard = createDispatchAuthorization({
    async $transaction(operation, options) {
      transactions++;
      await resume.promise;
      return prisma.$transaction(operation, options);
    },
  }, ({ id }) => ({ id }), clock);
  let decisionsAfterWait = 0;
  const onDecision = () => { decisionsAfterWait++; };
  const signal = new AbortController().signal;
  const pending = Array.from({ length: 4 }, () =>
    assert.rejects(guard.authorize(candidate, scopeFor(candidate), signal, onDecision), { message: "DESTINATION_DENIED" }));
  try {
    clock.advance(750);
    await Promise.all(pending);
    await assert.rejects(guard.authorize(candidate, scopeFor(candidate), signal, onDecision), { message: "DESTINATION_DENIED" });
    assert.equal(transactions, 4);
    resume.resolve();
    await waitForEvent(guard.drain(), "authorization slots reclaimed after database settles");
    assert.equal(decisionsAfterWait, 0);
    const scope = scopeFor(candidate);
    const permit = await guard.authorize(candidate, scope, signal, onDecision);
    permit.consume(scope);
    assert.equal(decisionsAfterWait, 2);
    assert.equal(transactions, 5);
  } finally {
    resume.resolve();
    await guard.drain();
  }
});

test("a database error during final authorization closes the socket and creates no LIVE row", async () => {
  const x = await dispatchFixture();
  x.repository.dispatchAuthorization = createDispatchAuthorization({
    $transaction: (operation, options) => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 / 0`;
      return operation(tx);
    }, options),
  }, (candidate) => ({ id: candidate.id }));
  try {
    x.worker.start();
    x.clock.advance(5000);
    await waitForEvent(x.denial.promise, "database error denies final authorization");
    assert.equal(x.network.requests.length, 0);
    assert.equal(x.network.closures, 1);
    await x.assertNoLive();
  } finally {
    await x.worker.stop();
  }
});

test("a lost database acknowledgement issues no permit and writes no LIVE result", async () => {
  const x = await dispatchFixture();
  let databaseSettled = false;
  x.repository.dispatchAuthorization = createCheckRepository({
    async $transaction(operation, options) {
      await prisma.$transaction(operation, options);
      databaseSettled = true;
      throw new Error("fixture lost authorization acknowledgement");
    },
  }, confirmationDatabase, "LIVE", x.clock).dispatchAuthorization;
  try {
    x.worker.start();
    x.clock.advance(5000);
    await waitForEvent(x.denial.promise, "uncertain authorization denied");
    assert.equal(databaseSettled, true);
    assert.equal(x.network.requests.length, 0);
    assert.equal(x.network.closures, 1);
    await x.assertNoLive();
  } finally {
    await x.worker.stop();
  }
});

test("an uncertain local HTTP write is neither replayed nor recorded as a LIVE availability result", async () => {
  const x = await dispatchFixture({
    async beforeSend() { throw new Error("fixture write completion unknown"); },
  });
  try {
    x.worker.start();
    x.clock.advance(5000);
    await waitForEvent(x.denial.promise, "failed write handoff closed the attempt");
    await x.worker.stop();
    assert.equal(x.network.requests.length, 1);
    assert.equal(x.network.closures, 1);
    await x.assertNoLive();
  } finally {
    await x.worker.stop();
  }
});

test("authorization deadline closes TLS and shutdown waits for the underlying database operation", async () => {
  const x = await dispatchFixture();
  const authorizing = deferred<void>();
  const resume = deferred<void>();
  const guard = createDispatchAuthorization({
    async $transaction(operation, options) {
      authorizing.resolve();
      await resume.promise;
      return prisma.$transaction(operation, options);
    },
  }, (candidate) => ({ id: candidate.id }), x.clock);
  x.repository.dispatchAuthorization = guard;
  try {
    x.worker.start();
    x.clock.advance(5000);
    await waitForEvent(authorizing.promise, "stalled authorization connection acquisition");
    x.clock.advance(750);
    await waitForEvent(x.denial.promise, "bounded authorization denial");
    assert.equal(x.network.requests.length, 0);
    assert.equal(x.network.closures, 1);
    let drained = false;
    const stopping = x.worker.stop().then(() => { drained = true; });
    await flush();
    assert.equal(drained, false);
    resume.resolve();
    await waitForEvent(stopping, "underlying authorization settles");
    assert.equal(x.network.requests.length, 0);
    await x.assertNoLive();
  } finally {
    resume.resolve();
    await x.worker.stop();
  }
});

test("a failed live check insert rolls back the projection, and stale live outcomes cannot overwrite edits", async () => {
  const row = await fixture();
  const live = createCheckRepository(prisma, confirmationDatabase, "LIVE");
  const [snapshot] = await live.candidates([row.id]);
  const conflictingId = randomUUID();
  await prisma.monitorCheck.create({ data: { id: conflictingId, monitorId: row.id, status: "DOWN" } });
  const signal = new AbortController().signal;
  await assert.rejects(live.save(snapshot, conflictingId, up, signal), { code: "P2002" });
  const rolledBack = await getMonitor(row.userId, row.id);
  assert.equal(rolledBack.status, "PENDING");
  assert.equal(rolledBack.statusSource, "UNKNOWN");
  await updateMonitor(row.userId, row.id, { expectedStatus: 204 });
  assert.equal(await live.save(snapshot, randomUUID(), up, signal), "stale");
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: row.id, source: "LIVE" } }), 0);
});

async function isolatedMonitorFixture(t: TestContext) {
  const schema = "race_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("schema", schema);
  const isolated = new PrismaClient({ datasourceUrl: url.toString() });
  t.after(async () => {
    await isolated.$disconnect();
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  });
  const provisioner = new Client({ connectionString: process.env.DATABASE_URL });
  await provisioner.connect();
  try {
    await provisioner.query(`CREATE SCHEMA "${schema}"`);
    await provisioner.query(`SET search_path TO "${schema}"`);
    for (const migration of ["20261221171422_init", "20261223090000_add_check_source", "20261224153000_add_incident_management", "20261224170000_add_notifications", "20261224183000_add_notification_preferences", "20261224193000_add_monitoring_grants"]) {
      await provisioner.query(await readFile(join("prisma", "migrations", migration, "migration.sql"), "utf8"));
    }
  } finally {
    await provisioner.end();
  }
  const owner = await isolated.user.create({
    data: { email: `${randomUUID()}@example.test`, name: "Race fixture", passwordHash: "fixture-only" },
  });
  return {
    isolated,
    repository: createCheckRepository(isolated, confirmationDatabase),
    createRow: () => isolated.monitor.create({
      data: { userId: owner.id, name: "Controlled monitor", url: fixtureUrl },
    }),
  };
}

async function holdAttempt(row: Awaited<ReturnType<typeof fixture>>, selectedRepo = repo) {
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
      ...selectedRepo,
      async save(...args) { const result = await selectedRepo.save(...args); scanComplete.resolve(); return result; },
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

test("a check-setting edit and a disable/re-enable race cancel obsolete attempts", async (t) => {
  const { isolated, repository, createRow } = await isolatedMonitorFixture(t);
  const original = database.$transaction;
  database.$transaction = isolated.$transaction.bind(isolated);
  try {
    for (const mutate of [
      (row: Awaited<ReturnType<typeof fixture>>) => updateMonitor(row.userId, row.id, { timeout: 1200 }),
      async (row: Awaited<ReturnType<typeof fixture>>) => {
        await updateMonitor(row.userId, row.id, { isActive: false });
        await updateMonitor(row.userId, row.id, { isActive: true });
      },
    ]) {
      const row = await createRow();
      const attempt = await holdAttempt(row, repository);
      try {
        await mutate(row);
        assert.equal(attempt.signal.aborted, true);
        attempt.response.resolve(200);
        await attempt.worker.stop();
        assert.equal(await isolated.monitorCheck.count({ where: { monitorId: row.id } }), 0);
      } finally {
        attempt.response.resolve(200);
        await attempt.worker.stop();
      }
    }
  } finally {
    database.$transaction = original;
  }
});

test("coordinated updates retry only confirmed serialization rollbacks and respect the cap", async (t) => {
  const { isolated, createRow } = await isolatedMonitorFixture(t);
  const original = database.$transaction;
  const transaction = isolated.$transaction.bind(isolated);
  const enabled = monitorChanges.enabled;
  try {
    monitorChanges.enabled = true;
    database.$transaction = (operation, options) => transaction(operation, options);
    for (const forcedConflicts of [1, 3]) {
      const row = await createRow();
      let attempts = 0;
      const rollbacks: unknown[] = [];
      database.$transaction = (operation, options) => {
        if (options?.isolationLevel !== Prisma.TransactionIsolationLevel.Serializable) {
          return transaction(operation, options);
        }
        attempts++;
        return transaction(async (tx) => {
          await tx.monitor.findUniqueOrThrow({ where: { id: row.id, userId: row.userId }, select: { id: true } });
          if (attempts <= forcedConflicts) {
            await isolated.monitor.update({ where: { id: row.id, userId: row.userId },
              data: { name: `Concurrent commit ${attempts}` } });
          }
          return operation(tx);
        }, options).catch((error: unknown) => {
          rollbacks.push(error);
          throw error;
        });
      };
      if (forcedConflicts === 1) {
        const updated = await updateMonitor(row.userId, row.id, { interval: 120 });
        assert.equal(updated.name, "Concurrent commit 1");
        assert.equal(updated.interval, 120);
        assert.equal(attempts, 2);
      } else {
        await assert.rejects(updateMonitor(row.userId, row.id, { interval: 120 }), { code: "P2034" });
        assert.equal(attempts, 3);
        const current = await isolated.monitor.findUniqueOrThrow({ where: { id: row.id } });
        assert.equal(current.name, "Concurrent commit 3");
        assert.equal(current.interval, row.interval);
      }
      assert.equal(rollbacks.length, forcedConflicts);
      for (const error of rollbacks) {
        assert.ok(error instanceof Prisma.PrismaClientKnownRequestError);
        assert.equal(error.code, "P2034");
      }
      assert.equal(monitorChanges.hasQuarantine, false);
      assert.equal(await isolated.monitorCheck.count({ where: { monitorId: row.id } }), 0);
    }
  } finally {
    database.$transaction = original;
    monitorChanges.enabled = enabled;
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

for (const [operation, outcome] of [
  ["create", "commit"], ["update", "commit"], ["delete", "commit"], ["update", "rollback"],
] as const) {
  test(`off-mode ${operation} remains protected until a lost acknowledgement is reconciled after ${outcome}`, async () => {
    const row = await fixture();
    const other = await fixture();
    const reachedWrite = deferred<void>();
    const settleWrite = deferred<void>();
    const rollback = new Error("Fixture requested rollback");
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
        // Keep both PostgreSQL fences until the assertions release the writer.
        // The fixture chooses the outcome. A separate test exercises production's serializable retry.
        shadow = original(async (tx) => {
          const result = await callback(tx);
          reachedWrite.resolve();
          await waitForEvent(settleWrite.promise, "release ambiguous fixture write", 1300);
          if (outcome === "rollback") throw rollback;
          return result;
        }, { ...options, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
        await waitForEvent(Promise.race([reachedWrite.promise, shadow.then(() => {
          throw new Error("Fixture write ended before the acknowledgement was lost");
        })]), "off-mode write dispatch");
        throw new Error("Fixture lost acknowledgement");
      };
      await assert.rejects(write(), { code: "MONITOR_WRITE_UNCONFIRMED" });
      database.$transaction = original;
      const protectedAccess = await Promise.allSettled([
        assert.rejects(listMonitors(row.userId, query), { code: "MONITOR_WRITE_UNCONFIRMED" }),
        operation !== "create" && assert.rejects(getMonitor(row.userId, row.id), { code: "MONITOR_WRITE_UNCONFIRMED" }),
        assert.rejects(write(), { code: "MONITOR_BUSY" }),
        assert.rejects(getMonitor(other.userId, row.id), { code: "P2025" }),
        assert.rejects(updateMonitor(row.userId, other.id, { name: "Not owned" }), { code: "P2025" }),
        assert.rejects(deleteMonitor(row.userId, other.id), { code: "P2025" }),
        listMonitors(other.userId, query).then(({ pagination }) => assert.equal(pagination.total, 1)),
      ]);
      for (const attempt of protectedAccess) if (attempt.status === "rejected") throw attempt.reason;
      assert.ok(monitorChanges.hasQuarantine);
      assert.ok(shadow);
      settleWrite.resolve();
      if (outcome === "rollback") await assert.rejects(shadow, (error) => error === rollback);
      else await shadow;
      await monitorChanges.reconcile(true);
      assert.equal(monitorChanges.hasQuarantine, false);
      const visible = (await listMonitors(row.userId, query)).monitors;
      if (operation === "create") assert.equal(visible.filter(({ name }) => name === "Ambiguous create").length, 1);
      if (operation === "update") {
        assert.equal(visible.find(({ id }) => id === row.id)?.name, outcome === "rollback" ? row.name : "Committed once");
      }
      if (operation === "delete") assert.equal(visible.some(({ id }) => id === row.id), false);
    } finally {
      database.$transaction = original;
      settleWrite.resolve();
      try {
        await shadow?.catch((error: unknown) => {
          if (outcome !== "rollback" || error !== rollback) throw error;
        });
      } finally {
        await monitorChanges.reconcile(true);
        monitorChanges.enabled = enabled;
      }
    }
  });
}

test("an off-mode update retries after a confirmed PostgreSQL serialization rollback", async (t) => {
  const schema = "serialization_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("schema", schema);
  const isolated = new PrismaClient({ datasourceUrl: url.toString() });
  t.after(async () => {
    await isolated.$disconnect();
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  });
  const provisioner = new Client({ connectionString: process.env.DATABASE_URL });
  await provisioner.connect();
  try {
    await provisioner.query(`CREATE SCHEMA "${schema}"`);
    await provisioner.query(`SET search_path TO "${schema}"`);
    for (const migration of ["20261221171422_init", "20261223090000_add_check_source", "20261224153000_add_incident_management", "20261224170000_add_notifications", "20261224183000_add_notification_preferences", "20261224193000_add_monitoring_grants"]) {
      await provisioner.query(await readFile(join("prisma", "migrations", migration, "migration.sql"), "utf8"));
    }
  } finally {
    await provisioner.end();
  }
  const owner = await isolated.user.create({
    data: { email: `${randomUUID()}@example.test`, name: "Isolated fixture", passwordHash: "fixture-only" },
  });
  const row = await isolated.monitor.create({ data: { userId: owner.id, name: "Original", url: fixtureUrl } });
  const snapshotRead = deferred<void>();
  const externalCommit = deferred<void>();
  const original = database.$transaction;
  const transaction = isolated.$transaction.bind(isolated);
  const enabled = monitorChanges.enabled;
  let attempts = 0;
  let conflict: unknown;
  let update: ReturnType<typeof updateMonitor> | undefined;
  try {
    monitorChanges.enabled = false;
    database.$transaction = async (operation, options) => {
      if (options?.isolationLevel !== Prisma.TransactionIsolationLevel.Serializable || ++attempts !== 1) {
        return transaction(operation, options);
      }
      try {
        return await transaction(async (tx) => {
          await tx.monitor.findUniqueOrThrow({ where: { id: row.id, userId: row.userId }, select: { id: true } });
          snapshotRead.resolve();
          await waitForEvent(externalCommit.promise, "concurrent update commits before the snapshot writer");
          return operation(tx);
        }, options);
      } catch (error) {
        conflict = error;
        throw error;
      }
    };
    update = updateMonitor(row.userId, row.id, { interval: 120 });
    void update.catch(() => {});
    await waitForEvent(snapshotRead.promise, "first serializable snapshot is established");
    await isolated.monitor.update({ where: { id: row.id, userId: row.userId }, data: { name: "Concurrent commit" } });
    externalCommit.resolve();
    await waitForEvent(update, "rolled-back update completes on a fresh transaction");
    assert.ok(conflict instanceof Prisma.PrismaClientKnownRequestError);
    assert.equal(conflict.code, "P2034");
    assert.equal(attempts, 2);
    assert.equal(monitorChanges.hasQuarantine, false);
    const current = await getMonitor(row.userId, row.id);
    assert.equal(current.name, "Concurrent commit");
    assert.equal(current.interval, 120);
  } finally {
    database.$transaction = original;
    monitorChanges.enabled = enabled;
    externalCommit.resolve();
    await update;
  }
});

test("shared-database owner updates preserve both edits within the production retry cap", async () => {
  const row = await fixture();
  const original = database.$transaction;
  const enabled = monitorChanges.enabled;
  let attempts = 0;
  try {
    monitorChanges.enabled = false;
    database.$transaction = (operation, options) => {
      if (options?.isolationLevel === Prisma.TransactionIsolationLevel.Serializable) attempts++;
      return original(operation, options);
    };
    const results = await Promise.allSettled([
      updateMonitor(row.userId, row.id, { name: "Shared concurrent edit" }),
      updateMonitor(row.userId, row.id, { interval: 120 }),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.ok(attempts >= 2 && attempts <= 6, "each update uses at most three transactions");
    assert.equal(monitorChanges.hasQuarantine, false);
    const current = await getMonitor(row.userId, row.id);
    assert.equal(current.name, "Shared concurrent edit");
    assert.equal(current.interval, 120);
  } finally {
    database.$transaction = original;
    monitorChanges.enabled = enabled;
  }
});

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
