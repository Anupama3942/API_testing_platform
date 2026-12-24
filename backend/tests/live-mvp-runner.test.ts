import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { after, before, test } from "node:test";
import type { TLSSocket } from "node:tls";
import { CheckSource, CheckStatus } from "@prisma/client";

import prisma from "../src/config/database";
import {
  acquireRunnerLease,
  APPROVED_MVP_DEFAULT_MAX_CHECKS,
  APPROVED_MVP_METHOD,
  APPROVED_MVP_URL,
  parseDisposableDatabaseUrl,
  parseMvpRunnerArgs,
  readApprovedTargets,
  readConfigurableLivePolicy,
  readMvpLivePolicy,
  runLiveMvp,
} from "../src/monitoring/live-mvp-runner";
import type { LiveNetwork } from "../src/monitoring/live-transport";
import {
  getAnalyticsOverview,
  getMonitorAnalytics,
  getMonitorChecks,
} from "../src/services/analytics.service";
import { deferred, flush, TestClock, waitForEvent } from "./monitoring-test-clock";

/**
 * Deterministic TestClock wrapper that lets tests await scheduler poll registration
 * so clock.advance(5_000) never fires a 750 ms dispatchAuthorization timer mid-flight.
 */
class SynchronizedTestClock extends TestClock {
  private pollWaiter?: ReturnType<typeof deferred<void>>;
  private pollRegistered = false;

  override schedule(callback: () => void, milliseconds: number): () => void {
    const cancel = super.schedule(callback, milliseconds);
    if (milliseconds === 5_000) {
      this.pollRegistered = true;
      const waiter = this.pollWaiter;
      this.pollWaiter = undefined;
      waiter?.resolve();
    }
    return cancel;
  }

  async waitForNextPoll(): Promise<void> {
    if (this.pollRegistered) {
      this.pollRegistered = false;
      return;
    }
    this.pollWaiter ??= deferred<void>();
    await waitForEvent(this.pollWaiter.promise, "scheduler 5s poll registration", 5_000);
    this.pollRegistered = false;
  }
}

function createLogWaiters() {
  const started = deferred<void>();
  const recorded = new Map<number, ReturnType<typeof deferred<void>>>();
  let recordedCount = 0;

  const waitForRecorded = (count: number) => {
    if (recordedCount >= count) return Promise.resolve();
    let waiter = recorded.get(count);
    if (!waiter) {
      waiter = deferred<void>();
      recorded.set(count, waiter);
    }
    return waitForEvent(waiter.promise, `LIVE MVP check recorded (${count})`, 5_000);
  };

  const log = (line: string) => {
    if (line.startsWith("LIVE MVP runner started ")) {
      started.resolve();
    } else if (line.startsWith("LIVE MVP check recorded (")) {
      recordedCount++;
      recorded.get(recordedCount)?.resolve();
    }
  };

  return {
    log,
    waitStarted: () => waitForEvent(started.promise, "LIVE MVP runner startup", 5_000),
    waitForRecorded,
  };
}

const fixturePublicIp = "93.184.215.14";
const createdUserIds: string[] = [];

function envFor(
  databaseUrl: string,
  monitorId: string,
  userId: string,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: databaseUrl,
    MONITORING_LIVE_EGRESS: "restricted",
    MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
      {
        monitorId,
        userId,
        url: APPROVED_MVP_URL,
        method: APPROVED_MVP_METHOD,
        addresses: [fixturePublicIp],
      },
    ]),
    ...overrides,
  };
}

function createHttpbinMockNetwork(options: {
  answers?: string[];
  status?: number;
  stall?: boolean;
  beforeTls?: () => Promise<void>;
} = {}) {
  const requests: RequestOptions[] = [];
  const requested = deferred<void>();
  let resolutions = 0;
  let bodiesDiscarded = 0;
  let closures = 0;

  const network: LiveNetwork = {
    async resolve(hostname) {
      assert.equal(hostname, "httpbin.org");
      resolutions++;
      return options.answers ?? [fixturePublicIp];
    },
    connect(settings) {
      let destroyed = false;
      const socket = Object.assign(new EventEmitter(), {
        remoteAddress: settings.host,
        remotePort: 443,
        authorized: true,
        alpnProtocol: "http/1.1",
        destroy() {
          if (destroyed) return;
          destroyed = true;
          queueMicrotask(() => {
            closures++;
            socket.emit("close");
          });
        },
      });
      queueMicrotask(() => {
        socket.emit("connect");
        void Promise.resolve().then(options.beforeTls).then(
          () => {
            if (!destroyed) socket.emit("secureConnect");
          },
          (error: unknown) => {
            if (!destroyed) socket.emit("error", error);
          },
        );
      });
      return socket as unknown as TLSSocket;
    },
    request(settings, respond) {
      requests.push(settings);
      const socket = (settings.createConnection as unknown as () => TLSSocket)();
      const req = Object.assign(new EventEmitter(), {
        destroy: () => socket.destroy(),
        end() {
          requested.resolve();
          queueMicrotask(() => {
            req.emit("finish");
            if (options.stall) return;
            respond({
              statusCode: options.status ?? 200,
              headers: { "set-cookie": ["never-persisted"] },
              destroy: () => {
                bodiesDiscarded++;
                socket.destroy();
              },
            } as unknown as IncomingMessage);
          });
        },
      });
      socket.once("close", () => req.emit("close"));
      return req as unknown as ClientRequest;
    },
  };

  return {
    network,
    requests,
    requested,
    get resolutions() {
      return resolutions;
    },
    get bodiesDiscarded() {
      return bodiesDiscarded;
    },
    get closures() {
      return closures;
    },
  };
}

async function createAccountWithMonitor(
  overrides: {
    url?: string;
    method?: "GET" | "HEAD";
    interval?: number;
    timeout?: number;
    expectedStatus?: number;
    isActive?: boolean;
  } = {},
) {
  const user = await prisma.user.create({
    data: {
      name: "MVP Runner Fixture",
      email: `mvp-runner-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "HTTPBin Status 200",
      url: overrides.url ?? APPROVED_MVP_URL,
      method: overrides.method ?? APPROVED_MVP_METHOD,
      interval: overrides.interval ?? 60,
      timeout: overrides.timeout ?? 5000,
      expectedStatus: overrides.expectedStatus ?? 200,
      isActive: overrides.isActive ?? true,
    },
    select: { id: true, userId: true },
  });
  return { userId: user.id, monitorId: monitor.id };
}

test("parseMvpRunnerArgs enforces explicit confirmation and bounded --max-checks", () => {
  assert.throws(() => parseMvpRunnerArgs([]), { code: "CONFIRMATION_REQUIRED" });
  assert.deepEqual(parseMvpRunnerArgs(["--confirm-approved-target"]), {
    confirmed: true,
    maxChecks: APPROVED_MVP_DEFAULT_MAX_CHECKS,
  });
  assert.deepEqual(parseMvpRunnerArgs(["--confirm-approved-target", "--max-checks", "3"]), {
    confirmed: true,
    maxChecks: 3,
  });
  assert.deepEqual(parseMvpRunnerArgs(["--confirm-approved-target", "--max-checks=1"]), {
    confirmed: true,
    maxChecks: 1,
  });
  assert.deepEqual(parseMvpRunnerArgs(["--confirm-approved-target", "--configurable", "--max-checks", "50"]), {
    confirmed: true,
    maxChecks: 50,
    configurable: true,
  });
  assert.throws(
    () => parseMvpRunnerArgs(["--confirm-approved-target", "--configurable", "--max-checks", "51"]),
    { code: "INVALID_ARGUMENTS" },
  );
  for (const invalid of [
    ["--confirm-approved-target", "--max-checks", "0"],
    ["--confirm-approved-target", "--max-checks", "21"],
    ["--confirm-approved-target", "--max-checks", "-1"],
    ["--confirm-approved-target", "--max-checks", "1.5"],
    ["--confirm-approved-target", "--max-checks", "1", "--max-checks", "2"],
    ["--confirm-approved-target", "--unknown-flag"],
    ["--confirm-approved-target", "positional"],
  ]) {
    assert.throws(() => parseMvpRunnerArgs(invalid), { code: "INVALID_ARGUMENTS" });
  }
});

test("parseDisposableDatabaseUrl rejects missing URL, public schema, and duplicate schema params", () => {
  assert.throws(() => parseDisposableDatabaseUrl(undefined), { code: "DATABASE_URL_REQUIRED" });
  assert.throws(() => parseDisposableDatabaseUrl("not-a-url"), { code: "DATABASE_URL_REQUIRED" });
  assert.throws(
    () => parseDisposableDatabaseUrl("postgresql://u:p@127.0.0.1:5432/db"),
    { code: "PUBLIC_SCHEMA_FORBIDDEN" },
  );
  assert.throws(
    () => parseDisposableDatabaseUrl("postgresql://u:p@127.0.0.1:5432/db?schema=public"),
    { code: "PUBLIC_SCHEMA_FORBIDDEN" },
  );
  assert.throws(
    () => parseDisposableDatabaseUrl("postgresql://u:p@127.0.0.1:5432/db?schema=PUBLIC"),
    { code: "PUBLIC_SCHEMA_FORBIDDEN" },
  );
  assert.throws(
    () => parseDisposableDatabaseUrl("postgresql://u:p@127.0.0.1:5432/db?schema=public&schema=temp"),
    { code: "DATABASE_URL_REQUIRED" },
  );
  assert.throws(
    () => parseDisposableDatabaseUrl("postgresql://u:p@127.0.0.1:5432/db?schema=bad-name"),
    { code: "PUBLIC_SCHEMA_FORBIDDEN" },
  );
  const parsed = parseDisposableDatabaseUrl("postgresql://u:p@127.0.0.1:5432/db?schema=live_mvp_test");
  assert.equal(parsed.schema, "live_mvp_test");
  assert.equal(parsed.allowLocalPlaintext, true);
});

test("readMvpLivePolicy restricts MVP to one exact GET https://httpbin.org/status/200 grant", () => {
  const userId = randomUUID();
  const monitorId = randomUUID();
  assert.ok(readMvpLivePolicy(envFor("postgresql://u:p@127.0.0.1:5432/db?schema=s", monitorId, userId)));

  for (const grant of [
    { monitorId, userId, url: "https://httpbin.org/status/500", method: "GET", addresses: [fixturePublicIp] },
    { monitorId, userId, url: "https://httpbin.org/redirect/1", method: "GET", addresses: [fixturePublicIp] },
    { monitorId, userId, url: "http://httpbin.org/status/200", method: "GET", addresses: [fixturePublicIp] },
    { monitorId, userId, url: "https://example.org/status/200", method: "GET", addresses: [fixturePublicIp] },
    { monitorId, userId, url: APPROVED_MVP_URL, method: "HEAD", addresses: [fixturePublicIp] },
    { monitorId, userId, url: APPROVED_MVP_URL, method: "GET", addresses: ["127.0.0.1"] },
  ]) {
    assert.equal(
      readMvpLivePolicy({
        MONITORING_LIVE_EGRESS: "restricted",
        MONITORING_LIVE_GRANTS_JSON: JSON.stringify([grant]),
      }),
      null,
    );
  }
  assert.equal(
    readMvpLivePolicy({
      MONITORING_LIVE_EGRESS: "restricted",
      MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
        { monitorId, userId, url: APPROVED_MVP_URL, method: "GET", addresses: [fixturePublicIp] },
        { monitorId: randomUUID(), userId, url: APPROVED_MVP_URL, method: "GET", addresses: [fixturePublicIp] },
      ]),
    }),
    null,
  );
  assert.equal(
    readMvpLivePolicy({
      ...envFor("postgresql://u:p@127.0.0.1:5432/db?schema=s", monitorId, userId),
      NODE_EXTRA_CA_CERTS: "/tmp/custom-ca.pem",
    }),
    null,
  );
});

before(async () => {
  await prisma.$connect();
});

after(async () => {
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await prisma.$disconnect();
});

test("single-runner advisory lock blocks a second concurrent runner until released", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const first = await acquireRunnerLease(databaseUrl);
  try {
    await assert.rejects(() => acquireRunnerLease(databaseUrl), { code: "RUNNER_ALREADY_ACTIVE" });
  } finally {
    await first.release();
  }
  const second = await acquireRunnerLease(databaseUrl);
  await second.release();
});

test("runner fails closed on mismatched, disabled, wrong-owner, or sub-60s monitor targets", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const wrongUrl = await createAccountWithMonitor({ url: "https://httpbin.org/status/500" });
  const disabled = await createAccountWithMonitor({ isActive: false });
  const fastInterval = await createAccountWithMonitor({ interval: 30 });
  const otherOwner = await createAccountWithMonitor();
  const anotherUser = await prisma.user.create({
    data: {
      name: "Other Tenant",
      email: `other-tenant-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(anotherUser.id);

  for (const [mId, uId] of [
    [wrongUrl.monitorId, wrongUrl.userId],
    [disabled.monitorId, disabled.userId],
    [fastInterval.monitorId, fastInterval.userId],
    [otherOwner.monitorId, anotherUser.id],
    [randomUUID(), anotherUser.id],
  ]) {
    await assert.rejects(
      () =>
        runLiveMvp({
          environment: envFor(databaseUrl, mId, uId),
          maxChecks: 1,
          confirmed: true,
          network: createHttpbinMockNetwork().network,
          log: () => {},
        }),
      { code: "MVP_TARGET_MISMATCH" },
    );
  }
});

test("bounded MVP run persists LIVE checks, sanitizes logs, preserves provenance, and integrates with Day 08 analytics", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const { userId, monitorId } = await createAccountWithMonitor({ timeout: 30_000 });
  const other = await createAccountWithMonitor();
  const mock = createHttpbinMockNetwork({ status: 200 });
  const logs: string[] = [];
  const events = createLogWaiters();
  const clock = new SynchronizedTestClock(Date.now());
  const running = runLiveMvp({
    environment: envFor(databaseUrl, monitorId, userId),
    maxChecks: 2,
    confirmed: true,
    network: mock.network,
    clock,
    log: (line) => {
      logs.push(line);
      events.log(line);
    },
  });

  // Start check 1 cleanly after worker.start() schedules the first 5s tick.
  await events.waitStarted();
  await clock.waitForNextPoll();
  clock.advance(5_000);
  // Wait for check 1 to finish committing before advancing past the 60s interval floor.
  await events.waitForRecorded(1);
  const firstCheck = await prisma.monitorCheck.findFirstOrThrow({
    where: { monitorId },
    select: { checkedAt: true },
  });
  // `nextDue = latestCheck + 60_000` (with PG timestamp written in UTC).
  // Advance one idle poll tick at a time until check 2's tick is due, then STOP advancing
  // so check 2's 750 ms dispatchAuthorization timer can never expire prematurely.
  const maxIdleTicks = 20;
  for (let i = 0; i < maxIdleTicks; i++) {
    await clock.waitForNextPoll();
    clock.advance(5_000);
    if (clock.wallTime() >= firstCheck.checkedAt.getTime() + 60_000) break;
    // Let any non-due scan settle before advancing again.
    await flush();
  }
  await events.waitForRecorded(2);
  const result = await running;

  assert.equal(result.exitCode, 0);
  assert.equal(result.cleanShutdown, true);
  assert.equal(result.savedChecks, 2);
  assert.equal(result.completedChecks, 2);
  assert.equal(result.deniedOrFailed, 0);
  assert.equal(mock.bodiesDiscarded, 2);
  assert.equal(mock.closures, 2);
  assert.equal(mock.requests[0].agent, false);
  assert.equal(mock.requests[0].hostname, "httpbin.org");
  assert.equal(mock.requests[0].path, "/status/200");

  // Logs must never contain the target URL, IP, or connection string.
  const combinedLogs = logs.join("\n");
  assert.ok(!combinedLogs.includes("httpbin.org"));
  assert.ok(!combinedLogs.includes(fixturePublicIp));
  assert.ok(!combinedLogs.includes("postgresql://"));

  const stored = await prisma.monitor.findUniqueOrThrow({ where: { id: monitorId } });
  assert.equal(stored.status, "UP");
  assert.equal(stored.statusSource, CheckSource.LIVE);

  const checks = await prisma.monitorCheck.findMany({
    where: { monitorId },
    orderBy: { checkedAt: "asc" },
  });
  assert.equal(checks.length, 2);
  for (const check of checks) {
    assert.equal(check.source, CheckSource.LIVE);
    assert.equal(check.status, CheckStatus.UP);
    assert.equal(check.statusCode, 200);
    assert.equal(check.errorMessage, null);
    assert.ok(check.responseTime !== null && check.responseTime >= 0);
  }

  // Day 08 analytics compatibility and strict source + tenant isolation.
  const liveAnalytics = await getMonitorAnalytics(userId, monitorId, { source: CheckSource.LIVE, range: "24h" });
  assert.equal(liveAnalytics.hasData, true);
  assert.equal(liveAnalytics.summary.totalChecks, 2);
  assert.equal(liveAnalytics.summary.observedSuccessRate, 100);
  assert.equal(liveAnalytics.provenance.attestationStatus, "UNATTESTED");
  assert.equal(liveAnalytics.provenanceCounts.SIMULATED, 0);
  assert.equal(liveAnalytics.provenanceCounts.UNKNOWN, 0);

  const simulatedAnalytics = await getMonitorAnalytics(userId, monitorId, { source: CheckSource.SIMULATED, range: "24h" });
  assert.equal(simulatedAnalytics.hasData, false);
  assert.equal(simulatedAnalytics.summary.observedSuccessRate, null);

  const overview = await getAnalyticsOverview(userId, { source: CheckSource.LIVE, range: "24h", page: 1, limit: 10 });
  assert.equal(overview.summary.totalChecks, 2);
  assert.equal(overview.provenance.attestationStatus, "UNATTESTED");

  const history = await getMonitorChecks(userId, monitorId, { source: CheckSource.LIVE, range: "24h", page: 1, limit: 20 });
  assert.equal(history.checks.length, 2);
  assert.equal("url" in history.meta.monitor, false);

  await assert.rejects(
    () => getMonitorAnalytics(other.userId, monitorId, { source: CheckSource.LIVE, range: "24h" }),
    { code: "P2025" },
  );
});

test("cross-process monitor disable before dispatch denies HTTP submission and saves no row", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const { userId, monitorId } = await createAccountWithMonitor();
  const mock = createHttpbinMockNetwork({
    beforeTls: async () => {
      await prisma.monitor.update({ where: { id: monitorId }, data: { isActive: false } });
    },
  });
  const events = createLogWaiters();
  const clock = new SynchronizedTestClock(Date.now());
  const running = runLiveMvp({
    environment: envFor(databaseUrl, monitorId, userId),
    maxChecks: 1,
    confirmed: true,
    network: mock.network,
    clock,
    log: events.log,
  });

  await events.waitStarted();
  await clock.waitForNextPoll();
  clock.advance(5_000);
  const result = await running;

  assert.equal(result.exitCode, 0);
  assert.equal(result.savedChecks, 0);
  assert.equal(result.deniedOrFailed, 1);
  assert.equal(mock.requests.length, 0);
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId } }), 0);
});

test("SIGINT cancels an in-flight stalled check, writes no row, and releases the runner lock", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const { userId, monitorId } = await createAccountWithMonitor();
  const mock = createHttpbinMockNetwork({ stall: true });
  const listeners = new Map<string, () => void>();
  const events = createLogWaiters();
  const clock = new SynchronizedTestClock(Date.now());

  const running = runLiveMvp({
    environment: envFor(databaseUrl, monitorId, userId),
    maxChecks: 5,
    confirmed: true,
    network: mock.network,
    clock,
    log: events.log,
    signalTarget: {
      addSignalListener: (event, handler) => listeners.set(event, handler),
      removeSignalListener: (event) => listeners.delete(event),
    },
  });

  await events.waitStarted();
  await clock.waitForNextPoll();
  clock.advance(5_000);
  await mock.requested.promise;
  await flush();
  listeners.get("SIGINT")?.();

  const result = await running;
  assert.equal(result.exitCode, 0);
  assert.equal(result.cleanShutdown, true);
  assert.equal(result.savedChecks, 0);
  assert.equal(mock.closures, 1);
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId } }), 0);

  // Lease must be released after clean shutdown.
  const lease = await acquireRunnerLease(databaseUrl);
  await lease.release();
});

test("readApprovedTargets and readConfigurableLivePolicy enforce dual exact target-pair approval", () => {
  const userId = randomUUID();
  const monitorA = randomUUID();
  const monitorB = randomUUID();
  const secondTargetUrl = "https://www.nextrolabs.com/";
  const secondIp = "2606:4700::1";
  const baseEnv: NodeJS.ProcessEnv = {
    MONITORING_LIVE_EGRESS: "restricted",
    MONITORING_LIVE_ALLOWED_TARGETS_JSON: JSON.stringify([
      { url: APPROVED_MVP_URL, method: "GET" },
      { url: secondTargetUrl, method: "GET" },
    ]),
    MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
      { monitorId: monitorA, userId, url: APPROVED_MVP_URL, method: "GET", addresses: [fixturePublicIp] },
      { monitorId: monitorB, userId, url: secondTargetUrl, method: "GET", addresses: [secondIp] },
    ]),
  };
  const targets = readApprovedTargets(baseEnv);
  assert.equal(targets?.length, 2);
  const policy = readConfigurableLivePolicy(baseEnv);
  assert.ok(policy);
  assert.equal(policy.monitorIds.length, 2);

  // Missing allowlist, empty, duplicate, missing trailing slash, HTTP, or swapped method all fail closed.
  assert.equal(readConfigurableLivePolicy({ ...baseEnv, MONITORING_LIVE_ALLOWED_TARGETS_JSON: undefined }), null);
  assert.equal(readConfigurableLivePolicy({ ...baseEnv, MONITORING_LIVE_ALLOWED_TARGETS_JSON: "[]" }), null);
  assert.equal(
    readConfigurableLivePolicy({
      ...baseEnv,
      MONITORING_LIVE_ALLOWED_TARGETS_JSON: JSON.stringify([
        { url: APPROVED_MVP_URL, method: "GET" },
        { url: APPROVED_MVP_URL, method: "GET" },
      ]),
    }),
    null,
  );
  assert.equal(
    readConfigurableLivePolicy({
      ...baseEnv,
      MONITORING_LIVE_ALLOWED_TARGETS_JSON: JSON.stringify([
        { url: APPROVED_MVP_URL, method: "GET" },
        { url: "https://www.nextrolabs.com", method: "GET" },
      ]),
    }),
    null,
  );
  assert.equal(
    readConfigurableLivePolicy({
      ...baseEnv,
      MONITORING_LIVE_ALLOWED_TARGETS_JSON: JSON.stringify([
        { url: APPROVED_MVP_URL, method: "GET" },
        { url: secondTargetUrl, method: "HEAD" },
      ]),
    }),
    null,
  );
  assert.equal(
    readConfigurableLivePolicy({
      ...baseEnv,
      NODE_EXTRA_CA_CERTS: "/tmp/rogue.pem",
    }),
    null,
  );
});

test("configurable multi-target runner polls only approved targets, ignores arbitrary user URLs, and isolates tenants", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const secondTargetUrl = "https://www.nextrolabs.com/";
  const secondIp = "2606:4700::1";
  const owner = await createAccountWithMonitor();
  const secondMonitor = await prisma.monitor.create({
    data: {
      userId: owner.userId,
      name: "Secondary Approved Site",
      url: secondTargetUrl,
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
    select: { id: true },
  });
  const unapprovedMonitor = await prisma.monitor.create({
    data: {
      userId: owner.userId,
      name: "Unapproved Arbitrary URL",
      url: "https://unapproved.example.org/secret",
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
    select: { id: true },
  });
  const otherTenant = await createAccountWithMonitor();

  const resolvedHosts: string[] = [];
  const requestedPaths: string[] = [];
  const network: LiveNetwork = {
    async resolve(hostname) {
      resolvedHosts.push(hostname);
      if (hostname === "httpbin.org") return [fixturePublicIp];
      if (hostname === "www.nextrolabs.com") return [secondIp];
      throw new Error("Unexpected unapproved DNS resolution");
    },
    connect(settings) {
      let destroyed = false;
      const socket = Object.assign(new EventEmitter(), {
        remoteAddress: settings.host,
        remotePort: 443,
        authorized: true,
        alpnProtocol: "http/1.1",
        destroy() {
          if (destroyed) return;
          destroyed = true;
          queueMicrotask(() => socket.emit("close"));
        },
      });
      queueMicrotask(() => {
        socket.emit("connect");
        queueMicrotask(() => {
          if (!destroyed) socket.emit("secureConnect");
        });
      });
      return socket as unknown as TLSSocket;
    },
    request(settings, respond) {
      requestedPaths.push(`${settings.hostname}${settings.path}`);
      const socket = (settings.createConnection as unknown as () => TLSSocket)();
      const req = Object.assign(new EventEmitter(), {
        destroy: () => socket.destroy(),
        end() {
          queueMicrotask(() => {
            req.emit("finish");
            respond({
              statusCode: 200,
              headers: {},
              destroy: () => socket.destroy(),
            } as unknown as IncomingMessage);
          });
        },
      });
      socket.once("close", () => req.emit("close"));
      return req as unknown as ClientRequest;
    },
  };

  const logs: string[] = [];
  const events = createLogWaiters();
  const clock = new SynchronizedTestClock(Date.now());
  const running = runLiveMvp({
    configurable: true,
    maxChecks: 2,
    confirmed: true,
    network,
    clock,
    log: (line) => {
      logs.push(line);
      events.log(line);
    },
    environment: {
      DATABASE_URL: databaseUrl,
      MONITORING_LIVE_EGRESS: "restricted",
      MONITORING_LIVE_ALLOWED_TARGETS_JSON: JSON.stringify([
        { url: APPROVED_MVP_URL, method: "GET" },
        { url: secondTargetUrl, method: "GET" },
      ]),
      MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
        { monitorId: owner.monitorId, userId: owner.userId, url: APPROVED_MVP_URL, method: "GET", addresses: [fixturePublicIp] },
        { monitorId: secondMonitor.id, userId: owner.userId, url: secondTargetUrl, method: "GET", addresses: [secondIp] },
      ]),
    },
  });

  // Both approved targets are due immediately on the first 5s tick.
  // Advance once and do not advance again while real PostgreSQL dispatchAuthorization transactions run.
  await events.waitStarted();
  await clock.waitForNextPoll();
  clock.advance(5_000);
  const result = await running;

  assert.equal(result.exitCode, 0);
  assert.equal(result.savedChecks, 2);
  assert.equal(result.deniedOrFailed, 0);
  assert.deepEqual(resolvedHosts.sort(), ["httpbin.org", "www.nextrolabs.com"]);
  assert.deepEqual(requestedPaths.sort(), ["httpbin.org/status/200", "www.nextrolabs.com/"]);

  // Unapproved and cross-tenant monitors must remain untouched.
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: unapprovedMonitor.id } }), 0);
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: otherTenant.monitorId } }), 0);
  assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: unapprovedMonitor.id } })).status, "PENDING");

  // Logs must remain sanitized.
  const combinedLogs = logs.join("\n");
  assert.ok(!combinedLogs.includes("httpbin.org"));
  assert.ok(!combinedLogs.includes("nextrolabs.com"));
  assert.ok(!combinedLogs.includes(fixturePublicIp));
  assert.ok(!combinedLogs.includes(secondIp));

  // Day 08 analytics reflects both LIVE targets with UNATTESTED provenance and zero URL leakage.
  const overview = await getAnalyticsOverview(owner.userId, { source: CheckSource.LIVE, range: "24h", page: 1, limit: 10 });
  assert.equal(overview.summary.totalChecks, 2);
  assert.equal(overview.provenance.attestationStatus, "UNATTESTED");
  assert.equal(overview.monitors.some((m) => "url" in m), false);
  await assert.rejects(
    () => getMonitorAnalytics(otherTenant.userId, secondMonitor.id, { source: CheckSource.LIVE, range: "24h" }),
    { code: "P2025" },
  );
});

test("configurable runner fails closed before polling if any granted monitor mismatches or is disabled", async () => {
  const databaseUrl = process.env.DATABASE_URL!;
  const secondTargetUrl = "https://www.nextrolabs.com/";
  const owner = await createAccountWithMonitor();
  const disabledSecond = await prisma.monitor.create({
    data: {
      userId: owner.userId,
      name: "Disabled Secondary",
      url: secondTargetUrl,
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: false,
    },
    select: { id: true },
  });
  let resolveCalls = 0;
  const network: LiveNetwork = {
    async resolve() {
      resolveCalls++;
      return [fixturePublicIp];
    },
    connect() {
      throw new Error("Should not connect");
    },
    request() {
      throw new Error("Should not send HTTP");
    },
  };
  await assert.rejects(
    () =>
      runLiveMvp({
        configurable: true,
        maxChecks: 2,
        confirmed: true,
        network,
        log: () => {},
        environment: {
          DATABASE_URL: databaseUrl,
          MONITORING_LIVE_EGRESS: "restricted",
          MONITORING_LIVE_ALLOWED_TARGETS_JSON: JSON.stringify([
            { url: APPROVED_MVP_URL, method: "GET" },
            { url: secondTargetUrl, method: "GET" },
          ]),
          MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
            { monitorId: owner.monitorId, userId: owner.userId, url: APPROVED_MVP_URL, method: "GET", addresses: [fixturePublicIp] },
            { monitorId: disabledSecond.id, userId: owner.userId, url: secondTargetUrl, method: "GET", addresses: ["2606:4700::1"] },
          ]),
        },
      }),
    { code: "MVP_TARGET_MISMATCH" },
  );
  assert.equal(resolveCalls, 0);
});
