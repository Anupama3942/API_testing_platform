import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckRepository } from "../src/monitoring/check-repository";
import type { Candidate, Clock, DispatchTarget } from "../src/monitoring/contracts";
import type { DestinationPolicy } from "../src/monitoring/destination-policy";
import { MonitorChanges } from "../src/monitoring/monitor-changes";
import type { WorkerLease } from "../src/monitoring/worker-policy";
import {
  createWorkerRuntime,
  WorkerRuntimeError,
} from "../src/monitoring/worker-runtime";
import type { WorkerState } from "../src/monitoring/worker-runtime";

class ManualClock implements Clock {
  private now = Date.parse("2026-12-24T12:00:00.000Z");
  private mono = 0;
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
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    }
    const rest = Math.max(0, target - this.mono);
    this.mono = target;
    this.now += rest;
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
  }
}

function makeCandidate(id: string, userId: string, latestCheck: Date | null = null): Candidate {
  return {
    id,
    userId,
    url: "https://secret-internal.example.test/api?token=never-expose",
    method: "GET",
    interval: 60,
    timeout: 5000,
    expectedStatus: 200,
    updatedAt: new Date("2026-12-24T11:00:00.000Z"),
    latestCheck,
  };
}

function makePolicy(ids: string[], userId: string): DestinationPolicy<DispatchTarget> {
  return {
    monitorIds: Object.freeze([...ids]),
    approve(candidate) {
      if (!ids.includes(candidate.id) || candidate.userId !== userId) return null;
      return {
        destination: "approved-host.example.test",
        target: { id: candidate.id, userId: candidate.userId, url: candidate.url, method: candidate.method },
      };
    },
  };
}

function makeLease(opts: { verify?: () => Promise<boolean> } = {}) {
  let released = false;
  let onLostCb: (() => void) | undefined;
  return {
    acquire: async (onLost: () => void): Promise<WorkerLease> => {
      onLostCb = onLost;
      return {
        verify: opts.verify ?? (async () => true),
        release: async () => { released = true; },
      };
    },
    triggerLost: () => onLostCb?.(),
    isReleased: () => released,
  };
}

function makeRepo(candidates: Candidate[], overrides: Partial<CheckRepository> = {}): CheckRepository {
  return {
    candidates: async (ids) => candidates.filter((c) => ids.includes(c.id)),
    isCurrent: async () => true,
    save: async () => "saved",
    reconcile: async () => "saved",
    ...overrides,
  };
}

test("worker rejects unsafe config and keeps gated-live blocked without explicit approval", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const monitorId = "22222222-2222-4222-8222-222222222222";
  const base = {
    mode: "controlled-test" as const,
    repository: makeRepo([makeCandidate(monitorId, userId)]),
    policy: makePolicy([monitorId], userId),
    transport: { check: async () => 200 },
    acquireLease: makeLease().acquire,
  };

  assert.throws(() => createWorkerRuntime({ ...base, minimumIntervalSeconds: 30 }), { code: "INVALID_WORKER_CONFIG" });
  assert.throws(() => createWorkerRuntime({ ...base, minimumBackoffMs: 1000 }), { code: "INVALID_WORKER_CONFIG" });
  assert.throws(() => createWorkerRuntime({ ...base, maximumTimeoutMs: 6000 }), { code: "INVALID_WORKER_CONFIG" });
  assert.throws(() => createWorkerRuntime({ ...base, mode: "gated-live" }), { code: "LIVE_ACTIVATION_BLOCKED" });
  assert.throws(() => createWorkerRuntime({ ...base, mode: "gated-live", liveActivationApproved: false }), { code: "LIVE_ACTIVATION_BLOCKED" });
});

test("worker transitions cleanly across STARTING -> READY -> STOPPING -> STOPPED and sanitizes health", async () => {
  const clock = new ManualClock();
  const userId = "11111111-1111-4111-8111-111111111111";
  const monitorId = "22222222-2222-4222-8222-222222222222";
  const lease = makeLease();
  const states: WorkerState[] = [];
  let heartbeats = 0;

  const worker = createWorkerRuntime({
    workerId: "worker-unit-1",
    mode: "controlled-test",
    clock,
    repository: makeRepo([makeCandidate(monitorId, userId)]),
    policy: makePolicy([monitorId], userId),
    transport: { check: async () => 200 },
    acquireLease: lease.acquire,
    heartbeatIntervalMs: 1000,
    heartbeatStaleMs: 3000,
    onStateChange: (s) => states.push(s.state),
    onHeartbeat: () => { heartbeats++; },
  });

  assert.equal(worker.health().state, "STOPPED");
  await worker.start();
  assert.deepEqual(states, ["STARTING", "READY"]);

  const healthJson = JSON.stringify(worker.health());
  assert.equal(worker.health().isHealthy, true);
  assert.ok(!healthJson.includes("secret-internal.example.test"));
  assert.ok(!healthJson.includes("never-expose"));

  await clock.advance(1100);
  assert.ok(heartbeats >= 1);
  assert.equal(worker.health().isHealthy, true);

  // Stop is idempotent and releases lease cleanly
  const [clean1, clean2] = await Promise.all([worker.stop(), worker.stop()]);
  assert.equal(clean1, true);
  assert.equal(clean2, true);
  assert.equal(lease.isReleased(), true);
  assert.deepEqual(states, ["STARTING", "READY", "STOPPING", "STOPPED"]);
  await assert.rejects(() => worker.start(), (e) => e instanceof WorkerRuntimeError && e.code === "WORKER_ALREADY_STOPPED");
});

test("startup target validation failure releases lease and ends in STOPPED", async () => {
  const lease = makeLease();
  const userId = "11111111-1111-4111-8111-111111111111";
  const monitorId = "22222222-2222-4222-8222-222222222222";
  const worker = createWorkerRuntime({
    mode: "controlled-test",
    repository: makeRepo([]),
    policy: makePolicy([monitorId], userId),
    transport: { check: async () => 200 },
    acquireLease: lease.acquire,
    validateTargets: async () => false,
  });

  await assert.rejects(() => worker.start(), { code: "TARGET_VALIDATION_FAILED" });
  assert.equal(lease.isReleased(), true);
  assert.equal(worker.health().state, "STOPPED");
  assert.equal(worker.health().lastErrorCategory, "STARTUP_FAILED");
});

test("consecutive scan failures degrade worker and recover when scans resume", async () => {
  const clock = new ManualClock();
  const userId = "11111111-1111-4111-8111-111111111111";
  const monitorId = "22222222-2222-4222-8222-222222222222";
  let failScans = true;
  const lease = makeLease();

  const worker = createWorkerRuntime({
    mode: "controlled-test",
    clock,
    repository: makeRepo([makeCandidate(monitorId, userId)], {
      candidates: async () => {
        if (failScans) throw new Error("db blip");
        return [];
      },
    }),
    policy: makePolicy([monitorId], userId),
    transport: { check: async () => 200 },
    acquireLease: lease.acquire,
    degradedScanFailureThreshold: 2,
    heartbeatIntervalMs: 1000,
    heartbeatStaleMs: 5000,
  });

  await worker.start();
  await clock.advance(11_000); // 2 scans at 5s and 10s
  assert.equal(worker.health().state, "DEGRADED");
  assert.equal(worker.health().isHealthy, false);
  assert.ok(worker.health().counters.scanFailures >= 2);

  failScans = false;
  await clock.advance(6000);
  assert.equal(worker.health().state, "READY");
  assert.equal(worker.health().isHealthy, true);
  assert.equal(worker.health().counters.consecutiveScanFailures, 0);

  await worker.stop();
});

test("lease loss transitions to DEGRADED, revokes all grants, and never auto-recovers", async () => {
  const clock = new ManualClock();
  const userId = "11111111-1111-4111-8111-111111111111";
  const monitorId = "22222222-2222-4222-8222-222222222222";
  const changes = new MonitorChanges(clock);
  const invalidated: string[] = [];
  changes.onInvalidate((id) => invalidated.push(id));
  const lease = makeLease({ verify: async () => true });

  const worker = createWorkerRuntime({
    mode: "controlled-test",
    clock,
    changes,
    repository: makeRepo([makeCandidate(monitorId, userId)]),
    policy: makePolicy([monitorId], userId),
    transport: { check: async () => 200 },
    acquireLease: lease.acquire,
    heartbeatIntervalMs: 1000,
    heartbeatStaleMs: 3000,
  });

  await worker.start();
  assert.equal(worker.health().activeGrantCount, 1);

  lease.triggerLost();
  assert.equal(worker.health().state, "DEGRADED");
  assert.equal(worker.health().activeGrantCount, 0);
  assert.equal(worker.health().revokedGrantCount, 1);
  assert.equal(worker.health().lastErrorCategory, "LEASE_LOST");
  assert.deepEqual(invalidated, [monitorId]);

  // Even if subsequent heartbeat verify returns true, lease loss remains fail-closed
  await clock.advance(2000);
  assert.equal(worker.health().state, "DEGRADED");
  assert.equal(worker.health().isHealthy, false);

  await worker.stop();
});

test("revokeMonitor immediately blocks future scheduling and notifies MonitorChanges", async () => {
  const clock = new ManualClock();
  const userId = "11111111-1111-4111-8111-111111111111";
  const monitorId = "22222222-2222-4222-8222-222222222222";
  const changes = new MonitorChanges(clock);
  const invalidated: string[] = [];
  changes.onInvalidate((id) => invalidated.push(id));
  let calls = 0;

  const worker = createWorkerRuntime({
    mode: "controlled-test",
    clock,
    changes,
    repository: makeRepo([makeCandidate(monitorId, userId)]),
    policy: makePolicy([monitorId], userId),
    transport: { check: async () => { calls++; return 200; } },
    acquireLease: makeLease().acquire,
    heartbeatIntervalMs: 10_000,
    heartbeatStaleMs: 30_000,
  });

  await worker.start();
  assert.equal(worker.revokeMonitor(monitorId), true);
  assert.equal(worker.revokeMonitor(monitorId), false);
  assert.equal(worker.health().activeGrantCount, 0);
  assert.equal(worker.health().revokedGrantCount, 1);
  assert.deepEqual(invalidated, [monitorId]);

  await clock.advance(10_000);
  assert.equal(calls, 0);
  await worker.stop();
});
