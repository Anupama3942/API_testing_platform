import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckRepository } from "../src/monitoring/check-repository";
import { runCheck, simulatedTransport } from "../src/monitoring/check-runner";
import type { Candidate, ControlledTransport, Diagnostic } from "../src/monitoring/contracts";
import { readDestinationPolicy } from "../src/monitoring/destination-policy";
import { MonitorChanges, MonitorWriteError } from "../src/monitoring/monitor-changes";
import { MonitoringScheduler } from "../src/monitoring/scheduler";
import { createShutdown } from "../src/monitoring/shutdown";
import { connectMonitoringDatabase, verifySimulationDatabase } from "../src/monitoring/simulation-isolation";
import { deferred, flush, TestClock, waitForEvent } from "./monitoring-test-clock";

function id(n: number) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function candidate(n: number, owner = 91, host = "service.test"): Candidate {
  return {
    id: id(n), userId: id(owner), url: `https://${host}/health`, method: "GET", expectedStatus: 200,
    interval: 60, timeout: 1000, latestCheck: null, updatedAt: new Date(0),
  };
}

function grant(row: Candidate, statusCode = 200) {
  return { monitorId: row.id, userId: row.userId, url: row.url, method: row.method, fixture: { kind: "response", statusCode } };
}

function scheduler(
  rows: Candidate[], clock: TestClock, overrides: Partial<CheckRepository> = {},
  transport: ControlledTransport = simulatedTransport, approved = rows,
) {
  const events: Diagnostic[] = [];
  const saved: string[] = [];
  const changes = new MonitorChanges(clock);
  const policy = readDestinationPolicy(JSON.stringify(approved.map((row) => grant(row, 200 + Number(row.id.slice(-2))))));
  assert.ok(policy);
  const worker = new MonitoringScheduler({
    clock, transport, policy, changes, report: (event) => events.push(event),
    repository: {
      candidates: async () => rows,
      isCurrent: async () => true,
      reconcile: async () => undefined,
      save: async (row) => {
        saved.push(row.id);
        const stored = rows.find(({ id }) => id === row.id);
        if (stored) stored.latestCheck = new Date(clock.wallTime());
        return "saved";
      },
      ...overrides,
    },
  });
  return { worker, events, saved, changes };
}

test("synthetic grants fail closed on invalid configuration, mismatched ownership, and changed destinations", () => {
  const row = candidate(1);
  const valid = grant(row);
  const customId = { ...valid, monitorId: "abcd0000-0000-4000-8000-000000000001" };
  for (const value of [
    "", "invalid", "[]", JSON.stringify([valid, valid]), JSON.stringify([{ ...valid, token: "ignored" }]),
    JSON.stringify([customId, { ...customId, monitorId: customId.monitorId.toUpperCase() }]),
    ...["http://service.test/health", "https://service.test:444/health", "https://service.test/health?",
      "https://user@service.test/health", "https://service.test/health#x", "https://example.org/health",
      "https://service.test/health?secret=placeholder", "https://SERVICE.test/health",
    ].map((url) => JSON.stringify([{ ...valid, url }])),
  ]) assert.equal(readDestinationPolicy(value), null);
  const policy = readDestinationPolicy(JSON.stringify([valid]));
  assert.ok(policy);
  assert.ok(policy.approve(row));
  assert.equal(policy.approve({ ...row, url: "https://service.test/other" }), null);
  assert.equal(policy.approve({ ...row, id: id(2) }), null);
  assert.equal(policy.approve({ ...row, userId: id(93) }), null);
  assert.equal(policy.approve({ ...row, method: "HEAD" }), null);
});

test("runner compares exact statuses, measures monotonic duration, and never passes destination data", async () => {
  const clock = new TestClock();
  const signal = new AbortController().signal;
  const fixture = { kind: "response", statusCode: 204 } as const;
  const transport: ControlledTransport = { async check(method, received) {
    assert.equal(method, "HEAD");
    assert.deepEqual(received, fixture);
    clock.advance(17);
    return 204;
  } };
  const options = { method: "HEAD", expectedStatus: 204, timeout: 1000, target: fixture } as const;
  assert.deepEqual(await runCheck(transport, clock, options, signal),
    { status: "UP", statusCode: 204, responseTime: 17, errorMessage: null });
  assert.deepEqual(await runCheck(transport, clock, { ...options, expectedStatus: 200 }, signal),
    { status: "DOWN", statusCode: 204, responseTime: 17, errorMessage: "UNEXPECTED_STATUS" });
});

test("runner classifies timeouts, sanitizes network failures, and discards cancellations", async () => {
  const clock = new TestClock();
  const caller = new AbortController();
  const options = { method: "GET", expectedStatus: 200, timeout: 100, target: { kind: "timeout" } } as const;
  const timeout = runCheck(simulatedTransport, clock, options, caller.signal);
  clock.advance(100);
  assert.deepEqual(await timeout, { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "TIMEOUT" });

  const unsafeTransport = { async check() { throw new Error("raw response, credential, or destination"); } };
  assert.deepEqual(await runCheck(unsafeTransport, clock, options, caller.signal),
    { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "NETWORK_FAILURE" });

  const cancelled = runCheck(simulatedTransport, clock, options, caller.signal);
  caller.abort();
  assert.equal(await cancelled, null);
  clock.advance(100);
});

test("initial checks start at the first five-second tick and subsequent checks wait for their full interval", async () => {
  const clock = new TestClock();
  const first = candidate(1);
  const previous = candidate(2);
  previous.latestCheck = new Date(clock.wallTime() - 54_000);
  const { worker, saved } = scheduler([first, previous], clock);
  worker.start();
  worker.start();
  clock.advance(4999);
  await flush();
  assert.deepEqual(saved, []);
  clock.advance(1);
  await flush();
  assert.deepEqual(saved, [first.id]);
  clock.advance(5000);
  await flush();
  assert.deepEqual(saved, [first.id, previous.id]);
  for (let i = 0; i < 10; i++) {
    clock.advance(5000);
    await flush();
  }
  assert.deepEqual(saved, [first.id, previous.id]);
  clock.advance(5000);
  await flush();
  assert.deepEqual(saved, [first.id, previous.id, first.id]);
  await worker.stop();
});

test("polls do not overlap and denied rows never reach transport", async () => {
  const clock = new TestClock();
  const row = candidate(1);
  const discovery = deferred<Candidate[]>();
  let scans = 0;
  let calls = 0;
  const { worker, events } = scheduler([row], clock, { candidates: () => { scans++; return discovery.promise; } },
    { async check() { calls++; return 200; } });
  worker.start();
  clock.advance(15_000);
  await flush();
  assert.equal(scans, 1);
  discovery.resolve([{ ...row, userId: id(93) }]);
  await flush();
  assert.equal(calls, 0);
  assert.deepEqual(events, ["DESTINATION_DENIED"]);
  await worker.stop();
  clock.advance(5000);
  assert.equal(scans, 1);
});

test("global, account, and origin limits defer work fairly without overlapping a monitor", async () => {
  const clock = new TestClock();
  const rows = [
    candidate(1, 91, "one.test"), { ...candidate(2, 91, "one.test"), url: "https://one.test/second" },
    candidate(3, 91, "three.test"), candidate(4, 91, "four.test"),
    candidate(5, 92, "five.test"), candidate(6, 92, "six.test"), candidate(7, 93, "seven.test"),
  ];
  const admitted: number[] = [];
  const responses: ReturnType<typeof deferred<number>>[] = [];
  const transport: ControlledTransport = {
    check(_method, fixture) {
      assert.equal(fixture.kind, "response");
      if (fixture.kind !== "response") throw new Error();
      admitted.push(fixture.statusCode);
      const response = deferred<number>();
      responses.push(response);
      return response.promise;
    },
  };
  const { worker } = scheduler(rows, clock, {}, transport);
  worker.start();
  clock.advance(5000);
  await flush();
  assert.deepEqual(admitted, [201, 203, 205, 206]);
  clock.advance(5000);
  await flush();
  assert.deepEqual(admitted, [201, 203, 205, 206]);
  for (const response of responses) response.resolve(200);
  await flush();
  clock.advance(5000);
  await flush();
  assert.deepEqual(admitted, [201, 203, 205, 206, 207, 202, 204]);
  for (const response of responses) response.resolve(200);
  await worker.stop();
});

test("uncertain persistence is reported without retrying the transport or write", async () => {
  const clock = new TestClock();
  const attempts: string[] = [];
  let requests = 0;
  const { worker, events } = scheduler([candidate(1)], clock, {
    async save(_row, attemptId) {
      attempts.push(attemptId);
      throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED");
    },
  }, { async check() { requests++; return 200; } });
  worker.start();
  for (let i = 0; i < 3; i++) {
    clock.advance(5000);
    await flush();
  }
  assert.equal(requests, 1);
  assert.equal(attempts.length, 1);
  assert.match(attempts[0], /^[\da-f-]{36}$/);
  assert.deepEqual(events, ["PERSISTENCE_UNCONFIRMED"]);
  await worker.stop();
});

test("shutdown is idempotent and disconnects only after the worker and HTTP drain", async () => {
  const clock = new TestClock();
  const steps: string[] = [];
  const worker = deferred<void>();
  const stop = createShutdown({
    stopMutations: () => {},
    stopWorker: () => { steps.push("stop"); return worker.promise; },
    closeHttp: async () => { steps.push("close"); },
    confirmTransactions: async () => true,
    forceHttp: () => { steps.push("force"); },
    disconnect: async () => { steps.push("disconnect"); },
    report: (event) => steps.push(event),
  }, clock);
  const first = stop();
  assert.equal(stop(), first);
  await flush();
  assert.deepEqual(steps, ["stop", "close"]);
  worker.resolve();
  assert.equal(await first, true);
  assert.deepEqual(steps, ["stop", "close", "disconnect"]);
});

test("shutdown does not disconnect Prisma if work has not drained", async () => {
  const clock = new TestClock();
  const steps: string[] = [];
  const stuck = deferred<void>();
  const stop = createShutdown({
    stopMutations: () => {},
    stopWorker: () => stuck.promise,
    closeHttp: () => stuck.promise,
    confirmTransactions: async () => assert.fail("confirm only after draining work"),
    forceHttp: () => { steps.push("force"); },
    disconnect: () => { steps.push("disconnect"); return stuck.promise; },
    report: (event) => steps.push(event),
  }, clock);
  const finished = stop();
  await flush();
  clock.advance(5000);
  await flush();
  assert.deepEqual(steps, ["force", "SHUTDOWN_DEADLINE", "SHUTDOWN_UNCONFIRMED"]);
  assert.equal(await finished, false);
  stuck.resolve();
});

test("shutdown bounds Prisma disconnect after work drains", async () => {
  const clock = new TestClock();
  const steps: string[] = [];
  const stuck = deferred<void>();
  const stop = createShutdown({
    stopMutations: () => {},
    stopWorker: async () => {},
    closeHttp: async () => {},
    confirmTransactions: async () => true,
    forceHttp: () => steps.push("force"),
    disconnect: () => stuck.promise,
    report: (event) => steps.push(event),
  }, clock);
  const finished = stop();
  await flush();
  clock.advance(2000);
  assert.equal(await finished, false);
  assert.deepEqual(steps, ["DISCONNECT_FAILED"]);
  stuck.resolve();
});

test("shortening the interval from 3600 to 60 seconds uses the persisted check", async () => {
  const clock = new TestClock();
  const row = { ...candidate(1), interval: 3600 };
  const { worker, saved, changes } = scheduler([row], clock);
  try {
    worker.start();
    clock.advance(5000);
    await flush();
    assert.deepEqual(saved, [row.id]);
    row.interval = 60;
    changes.invalidate(row.id);
    for (let i = 0; i < 11; i++) {
      clock.advance(5000);
      await flush();
    }
    clock.advance(4999);
    await flush();
    assert.deepEqual(saved, [row.id]);
    clock.advance(1);
    await flush();
    assert.deepEqual(saved, [row.id, row.id]);
  } finally {
    await worker.stop();
  }
});

test("editing settings discards failure backoff and late reconciliation cannot reinstate it", async () => {
  const clock = new TestClock();
  const row = candidate(1);
  const reconcile = deferred<"absent">();
  let writes = 0;
  const { worker, changes } = scheduler([row], clock, {
    async save() {
      writes++;
      if (writes <= 2) throw new Error("unavailable");
      if (writes === 3) throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED");
      row.latestCheck = new Date(clock.wallTime());
      return "saved";
    },
    reconcile: () => reconcile.promise,
  });
  try {
    worker.start();
    for (let tick = 0; tick < 2; tick++) { clock.advance(5000); await flush(); }
    assert.equal(writes, 2);
    clock.advance(5000);
    await flush();
    assert.equal(writes, 2);
    changes.invalidate(row.id);
    clock.advance(5000);
    await flush();
    assert.equal(writes, 3);
    assert.equal(changes.isQuarantined(row.id), true);
    clock.advance(5000);
    await flush();
    changes.invalidate(row.id);
    reconcile.resolve("absent");
    await flush();
    assert.equal(writes, 4);
  } finally {
    reconcile.resolve("absent");
    await worker.stop();
  }
});

test("coordination bounds active work, two waiters per key, and sixteen total waiters", async () => {
  const clock = new TestClock();
  const gate = new MonitorChanges(clock);
  const held = deferred<void>();
  const entered: number[] = [];
  const active = Array.from({ length: 4 }, (_, n) => gate.exclusive(id(n), async () => {
    entered.push(n);
    await held.promise;
  }));
  const enqueue = (key: string) => gate.exclusive(key, async () => {}).catch((error: unknown) => error);
  const queued = [enqueue(id(0)), enqueue(id(0))];
  try {
    await flush();
    assert.deepEqual(entered, [0, 1, 2, 3]);
    assert.equal(gate.saturated, true);
    await assert.rejects(gate.exclusive(id(0), async () => assert.fail()), { code: "MONITOR_BUSY" });
    for (let n = 4; n < 18; n++) queued.push(enqueue(id(n)));
    await assert.rejects(gate.exclusive(id(25), async () => assert.fail()), { code: "MONITOR_BUSY" });
    clock.advance(249);
    assert.equal(gate.saturated, true);
    clock.advance(1);
    for (const error of await Promise.all(queued)) {
      assert.ok(error instanceof MonitorWriteError && error.code === "MONITOR_BUSY");
    }
  } finally {
    clock.advance(250);
    held.resolve();
    await Promise.allSettled([...active, ...queued]);
  }
});

test("cancelling queued work removes it without releasing an active write", async () => {
  const clock = new TestClock();
  const gate = new MonitorChanges(clock);
  const held = deferred<void>();
  const signal = new AbortController();
  const active = gate.exclusive(id(1), () => held.promise, signal.signal);
  const waiter = new AbortController();
  const cancelled = assert.rejects(gate.exclusive(id(1), async () => assert.fail(), waiter.signal),
    { code: "MONITOR_BUSY" });
  const ran: string[] = [];
  const queued = gate.exclusive(id(1), async () => { ran.push("first"); });
  let subsequent: Promise<void> | undefined;
  try {
    await flush();
    waiter.abort();
    signal.abort();
    await cancelled;
    subsequent = gate.exclusive(id(1), async () => { ran.push("second"); });
    assert.deepEqual(ran, []);
    held.resolve();
    await Promise.all([queued, subsequent]);
    assert.deepEqual(ran, ["first", "second"]);
  } finally {
    held.resolve();
    await Promise.allSettled([active, queued, cancelled, subsequent]);
  }
});

test("preflight capacity is released only after the admitted reads finish", async () => {
  const changes = new MonitorChanges();
  const held = deferred<void>();
  const active = Array.from({ length: 4 }, () => changes.preflight(() => held.promise));
  try {
    await assert.rejects(changes.preflight(async () => assert.fail()), { code: "MONITOR_BUSY" });
    held.resolve();
    await Promise.all(active);
    assert.equal(await changes.preflight(async () => "read"), "read");
  } finally {
    held.resolve();
    await Promise.allSettled(active);
  }
});

test("four uncertain transactions pause admission until database reconciliation frees a slot", async () => {
  const clock = new TestClock();
  const row = candidate(5);
  const { worker, saved, changes } = scheduler([row], clock);
  let ended = false;
  try {
    for (let n = 1; n <= 4; n++) {
      await assert.rejects(changes.exclusive(id(n), async () => {
        throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => n === 1 && ended);
      }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    }
    worker.start();
    clock.advance(5000);
    await flush();
    assert.deepEqual(saved, []);
    ended = true;
    clock.advance(5000);
    await flush();
    assert.deepEqual(saved, [row.id]);
    assert.equal(changes.isQuarantined(id(2)), true);
  } finally {
    await worker.stop();
  }
});

test("bounded reconciliation retains an unconfirmed key when proof never arrives", async () => {
  const changes = new MonitorChanges();
  let attempts = 0;
  await assert.rejects(changes.exclusive(id(1), async () => {
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
      attempts++;
      return false;
    });
  }), { code: "MONITOR_WRITE_UNCONFIRMED" });
  for (let n = 0; n < 6; n++) await changes.reconcile();
  assert.equal(attempts, 3);
  assert.equal(changes.isQuarantined(id(1)), true);
  await assert.rejects(changes.exclusive(id(1), async () => assert.fail()), { code: "MONITOR_BUSY" });
});

test("a missing event fails at its deadline with a descriptive message", async () => {
  const clock = new TestClock();
  let failed = false;
  const result = waitForEvent(deferred<void>().promise, "fixture transport start", 100, clock)
    .catch((error: unknown) => { failed = true; throw error; });
  const expected = assert.rejects(result, /Timed out waiting for fixture transport start/);
  clock.advance(99);
  await flush();
  assert.equal(failed, false);
  clock.advance(1);
  await expected;
  assert.equal(failed, true);
  await waitForEvent(Promise.resolve(), "subsequent event", 100, clock);
});

test("off mode needs no simulation proof and invalid isolation configuration fails closed", async () => {
  assert.equal(await connectMonitoringDatabase("off", {}), undefined);
  await assert.rejects(connectMonitoringDatabase("simulated", {}), { code: "SIMULATION_ISOLATION_UNVERIFIED" });
  await assert.rejects(verifySimulationDatabase({ DATABASE_URL: "ordinary-database" }),
    { code: "SIMULATION_ISOLATION_UNVERIFIED" });
});

test("shutdown closes admission, drains a pending create, then reconciles a lost acknowledgement", async () => {
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const created = deferred<void>();
  const scope = { id: id(1), ownerId: id(91), create: true };
  const events: string[] = [];
  const mutation = changes.mutate(scope, undefined, async () => {
    await created.promise;
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
      events.push("authoritative state verified");
      return true;
    });
  });
  const refused = assert.rejects(mutation, { code: "MONITOR_WRITE_UNCONFIRMED" });
  const stop = createShutdown({
    stopMutations: () => changes.stopMutations(),
    stopWorker: async () => { events.push("worker stopped"); },
    closeHttp: () => changes.drainMutations(),
    confirmTransactions: async () => { await changes.reconcile(true); return !changes.hasQuarantine; },
    forceHttp: () => assert.fail("clean shutdown must not force HTTP closed"),
    disconnect: async () => { events.push("disconnected"); },
    report: (event) => events.push(event),
  }, clock);
  try {
    const finished = stop();
    await flush();
    assert.deepEqual(events, ["worker stopped"]);
    await assert.rejects(changes.mutate({ ...scope, id: id(2) }, undefined, async () => assert.fail()), { code: "MONITOR_BUSY" });
    created.resolve();
    await refused;
    assert.equal(await finished, true);
    assert.deepEqual(events, ["worker stopped", "authoritative state verified", "disconnected"]);
  } finally {
    created.resolve();
    await Promise.allSettled([refused, stop()]);
  }
});

test("shutdown deadline keeps unconfirmed mutations quarantined without disconnecting Prisma", async () => {
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const scope = { id: id(1), ownerId: id(91) };
  const proof = deferred<boolean>();
  const events: string[] = [];
  await assert.rejects(changes.mutate(scope, undefined, async () => {
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", () => proof.promise);
  }), { code: "MONITOR_WRITE_UNCONFIRMED" });
  const stop = createShutdown({
    stopMutations: () => changes.stopMutations(),
    stopWorker: async () => {},
    closeHttp: () => changes.drainMutations(),
    confirmTransactions: async () => { await changes.reconcile(true); return !changes.hasQuarantine; },
    forceHttp: () => events.push("forced"),
    disconnect: async () => { events.push("disconnected"); },
    report: (event) => events.push(event),
  }, clock);
  try {
    const finished = stop();
    await flush();
    clock.advance(5000);
    assert.equal(await finished, false);
    assert.deepEqual(events, ["forced", "SHUTDOWN_DEADLINE", "SHUTDOWN_UNCONFIRMED"]);
    assert.equal(changes.isQuarantined(scope.id), true);
  } finally {
    proof.resolve(false);
    await changes.reconcile();
  }
});

test("off-mode admission is bounded across pending and quarantined writes", async () => {
  const changes = new MonitorChanges(new TestClock());
  const held = deferred<void>();
  const scope = (n: number) => ({ id: id(n), ownerId: id(n + 30) });
  let canSettle = false;
  const active = changes.mutate(scope(1), undefined, () => held.promise);
  try {
    for (let n = 2; n <= 20; n++) {
      await assert.rejects(changes.mutate(scope(n), undefined, async () => {
        throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => n === 2 && canSettle);
      }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    }
    await assert.rejects(changes.mutate(scope(21), undefined, async () => assert.fail()), { code: "MONITOR_BUSY" });
    canSettle = true;
    await changes.reconcile(true);
    assert.equal(changes.isQuarantined(scope(2).id), false);
    assert.equal(changes.isQuarantined(scope(3).id), true);
    assert.equal(await changes.mutate(scope(21), undefined, async () => "admitted"), "admitted");
  } finally {
    held.resolve();
    await active;
  }
});

test("off-mode recovery frees a full quarantine fairly without requests from its owners", async () => {
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const confirmations: string[] = [];
  let available = false;
  let writes = 0;
  const unrelated = { id: id(21), ownerId: id(99) };
  changes.startMutationRecovery();
  try {
    for (let n = 1; n <= 20; n++) {
      const ownerId = id(n <= 8 ? 30 : n + 30);
      await assert.rejects(changes.mutate({ id: id(n), ownerId }, undefined, async () => {
        writes++;
        throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
          confirmations.push(ownerId);
          return available;
        });
      }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    }
    assert.equal(changes.enabled, false);
    await assert.rejects(changes.mutate(unrelated, undefined, async () => assert.fail()), { code: "MONITOR_BUSY" });
    clock.advance(0);
    await flush();
    assert.equal(changes.isQuarantined(id(1)), true);
    assert.deepEqual(confirmations, [id(30)]);
    available = true;
    clock.advance(250);
    await flush();
    assert.deepEqual(confirmations, [id(30), id(39)]);
    assert.equal(await changes.mutate(unrelated, undefined, async () => "admitted"), "admitted");
    for (let n = 0; n < 19; n++) {
      clock.advance(250);
      await flush();
    }
    assert.equal(changes.hasQuarantine, false);
    assert.equal(writes, 20);
    assert.equal(confirmations.length, 21);
    clock.advance(300_000);
    await flush();
    assert.equal(confirmations.length, 21);
  } finally {
    changes.stopMutations();
    await changes.drainMutations();
  }
});

test("failed background confirmation backs off and never drops protection", async () => {
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const scope = { id: id(1), ownerId: id(91) };
  const attempts: number[] = [];
  changes.startMutationRecovery();
  try {
    await assert.rejects(changes.mutate(scope, undefined, async () => {
      throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
        attempts.push(clock.monotonicTime());
        if (attempts.length % 2) throw new Error("fixture database unavailable");
        return false;
      });
    }), { code: "MONITOR_WRITE_UNCONFIRMED" });
    clock.advance(0);
    await flush();
    clock.advance(499);
    await flush();
    assert.deepEqual(attempts, [0]);
    for (const delta of [1, 1000, 2000, 4000, 8000, 16000, 30_000, 30_000]) {
      clock.advance(delta);
      await flush();
    }
    assert.deepEqual(attempts, [0, 500, 1500, 3500, 7500, 15500, 31500, 61500, 91500]);
    assert.equal(changes.isQuarantined(scope.id), true);
    await assert.rejects(changes.mutate(scope, undefined, async () => assert.fail()), { code: "MONITOR_BUSY" });
  } finally {
    changes.stopMutations();
    await changes.drainMutations();
  }
});

test("shutdown and owner reads share active recovery and shutdown stops scheduling", async () => {
  const clock = new TestClock();
  const changes = new MonitorChanges(clock);
  const proof = deferred<boolean>();
  const scope = { id: id(1), ownerId: id(91) };
  const other = { id: id(2), ownerId: id(92) };
  const events: string[] = [];
  changes.startMutationRecovery();
  await assert.rejects(changes.mutate(scope, undefined, async () => {
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", () => {
      events.push("first confirmation");
      return proof.promise;
    });
  }), { code: "MONITOR_WRITE_UNCONFIRMED" });
  await assert.rejects(changes.mutate(other, undefined, async () => {
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", async () => {
      events.push("final confirmation");
      return true;
    });
  }), { code: "MONITOR_WRITE_UNCONFIRMED" });
  clock.advance(0);
  await flush();
  const read = changes.settleRead(scope.ownerId, scope.id);
  const stop = createShutdown({
    stopMutations: () => changes.stopMutations(),
    stopWorker: async () => {},
    closeHttp: () => changes.drainMutations(),
    confirmTransactions: async () => { await changes.reconcile(true); return !changes.hasQuarantine; },
    forceHttp: () => assert.fail("confirmed shutdown must not force HTTP closed"),
    disconnect: async () => { events.push("disconnected"); },
    report: (event) => events.push(event),
  }, clock);
  try {
    const finished = stop();
    await flush();
    clock.advance(1000);
    await flush();
    assert.deepEqual(events, ["first confirmation"]);
    proof.resolve(true);
    await read;
    assert.equal(await finished, true);
    assert.deepEqual(events, ["first confirmation", "final confirmation", "disconnected"]);
    clock.advance(300_000);
    await flush();
    assert.equal(events.length, 3);
  } finally {
    proof.resolve(true);
    await Promise.allSettled([read, stop()]);
  }
});
