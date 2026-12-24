import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { CheckSource } from "@prisma/client";

import prisma, { confirmationDatabase } from "../src/config/database";
import { createCheckRepository } from "../src/monitoring/check-repository";
import type { Clock, DispatchTarget } from "../src/monitoring/contracts";
import type { DestinationPolicy } from "../src/monitoring/destination-policy";
import { acquireWorkerLease } from "../src/monitoring/worker-policy";
import { createWorkerRuntime } from "../src/monitoring/worker-runtime";

class HybridClock implements Clock {
  private now = Date.now();
  private mono = performance.now();
  private seq = 0;
  private timers = new Map<number, { due: number; fn: () => void }>();

  wallTime() { return this.now; }
  monotonicTime() { return this.mono; }
  schedule(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.set(id, { due: this.mono + ms, fn });
    return () => { this.timers.delete(id); };
  }
  async advance(ms: number) {
    const target = this.mono + ms;
    while (true) {
      const next = [...this.timers.entries()]
        .filter(([, entry]) => entry.due <= target)
        .sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [id, entry] = next;
      this.timers.delete(id);
      const delta = Math.max(0, entry.due - this.mono);
      this.mono = entry.due;
      this.now += delta;
      entry.fn();
      await new Promise((r) => setTimeout(r, 30));
    }
    const rest = Math.max(0, target - this.mono);
    this.mono = target;
    this.now += rest;
    await new Promise((r) => setTimeout(r, 30));
  }
}

const createdUserIds: string[] = [];

async function createFixture() {
  const user = await prisma.user.create({
    data: {
      name: "Worker Test Owner",
      email: `worker-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "Simulated Worker Monitor",
      url: "https://fixture.example.test/health",
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
  });
  return { userId: user.id, monitor };
}

function makePolicy(monitorId: string, userId: string): DestinationPolicy<DispatchTarget> {
  return {
    monitorIds: Object.freeze([monitorId]),
    approve(candidate) {
      if (candidate.id !== monitorId || candidate.userId !== userId) return null;
      return {
        destination: "fixture.example.test",
        target: { id: candidate.id, userId: candidate.userId, url: candidate.url, method: candidate.method },
      };
    },
  };
}

before(async () => {
  await prisma.$connect();
});

after(async () => {
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await prisma.$disconnect();
});

test("single-instance PostgreSQL advisory lock prevents duplicate workers and recovers after release", async () => {
  const dbUrl = process.env.DATABASE_URL;
  assert.ok(dbUrl);
  const lockKey = `worker-test:${randomUUID()}`;

  const lease1 = await acquireWorkerLease(dbUrl, lockKey);
  assert.equal(await lease1.verify(), true);

  await assert.rejects(() => acquireWorkerLease(dbUrl, lockKey), { code: "WORKER_ALREADY_ACTIVE" });

  // Simulated crash/release allows replacement worker to acquire lock immediately
  await lease1.release();
  const lease2 = await acquireWorkerLease(dbUrl, lockKey);
  assert.equal(await lease2.verify(), true);
  await lease2.release();
});

test("worker persists scheduled SIMULATED check, enforces >=60s floor across restart, and honors revocation", async () => {
  const dbUrl = process.env.DATABASE_URL;
  assert.ok(dbUrl);
  const { userId, monitor } = await createFixture();
  const lockKey = `worker-sched:${randomUUID()}`;
  const repo = createCheckRepository(prisma, confirmationDatabase, CheckSource.SIMULATED);
  let transportCalls = 0;

  // Worker 1 executes initial due check
  const clock1 = new HybridClock();
  const worker1 = createWorkerRuntime({
    mode: "simulated",
    clock: clock1,
    repository: repo,
    policy: makePolicy(monitor.id, userId),
    transport: { check: async () => { transportCalls++; return 200; } },
    acquireLease: (onLost) => acquireWorkerLease(dbUrl, lockKey, onLost),
    heartbeatIntervalMs: 10_000,
    heartbeatStaleMs: 30_000,
  });

  await worker1.start();
  await clock1.advance(5500);
  assert.equal(transportCalls, 1);
  assert.equal(worker1.health().counters.savedChecks, 1);
  assert.equal(await prisma.monitorCheck.count({ where: { monitorId: monitor.id, source: CheckSource.SIMULATED } }), 1);
  assert.equal(await worker1.stop(), true);

  // Worker 2 restarts right away: resumes from persisted latestCheck -> MUST NOT fire burst check within 60s
  const clock2 = new HybridClock();
  const worker2 = createWorkerRuntime({
    mode: "simulated",
    clock: clock2,
    repository: repo,
    policy: makePolicy(monitor.id, userId),
    transport: { check: async () => { transportCalls++; return 200; } },
    acquireLease: (onLost) => acquireWorkerLease(dbUrl, lockKey, onLost),
    heartbeatIntervalMs: 10_000,
    heartbeatStaleMs: 30_000,
  });

  await worker2.start();
  await clock2.advance(10_000);
  assert.equal(transportCalls, 1); // no burst check after restart!

  // Revoke monitor before the 60s boundary -> zero further checks even after advancing past 60s
  assert.equal(worker2.revokeMonitor(monitor.id), true);
  await clock2.advance(65_000);
  assert.equal(transportCalls, 1);
  assert.equal(await worker2.stop(), true);
});
