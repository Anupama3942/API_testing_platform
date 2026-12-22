import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckRepository } from "../src/monitoring/check-repository";
import { runCheck, simulatedTransport } from "../src/monitoring/check-runner";
import type { Candidate, ControlledTransport, Diagnostic } from "../src/monitoring/contracts";
import { readDestinationPolicy } from "../src/monitoring/destination-policy";
import { MonitorChanges } from "../src/monitoring/monitor-changes";
import { MonitoringScheduler } from "../src/monitoring/scheduler";
import { createShutdown } from "../src/monitoring/shutdown";
import { deferred, flush, TestClock } from "./monitoring-test-clock";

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
  const policy = readDestinationPolicy(JSON.stringify(approved.map((row) => grant(row, 200 + Number(row.id.slice(-2))))));
  assert.ok(policy);
  const worker = new MonitoringScheduler({
    clock, transport, policy, changes: new MonitorChanges(), report: (event) => events.push(event),
    repository: {
      candidates: async () => rows,
      isCurrent: async () => true,
      save: async (row) => { saved.push(row.id); return "saved"; },
      ...overrides,
    },
  });
  return { worker, events, saved };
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
  const options = { method: "HEAD", expectedStatus: 204, timeout: 1000, fixture } as const;
  assert.deepEqual(await runCheck(transport, clock, options, signal),
    { status: "UP", statusCode: 204, responseTime: 17, errorMessage: null });
  assert.deepEqual(await runCheck(transport, clock, { ...options, expectedStatus: 200 }, signal),
    { status: "DOWN", statusCode: 204, responseTime: 17, errorMessage: "UNEXPECTED_STATUS" });
});

test("runner classifies timeouts, sanitizes network failures, and discards cancellations", async () => {
  const clock = new TestClock();
  const caller = new AbortController();
  const options = { method: "GET", expectedStatus: 200, timeout: 100, fixture: { kind: "timeout" } } as const;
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
    async save(_row, attemptId) { attempts.push(attemptId); return "unconfirmed"; },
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
    stopWorker: () => { steps.push("stop"); return worker.promise; },
    closeHttp: async () => { steps.push("close"); },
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

test("shutdown bounds stuck work and a stuck Prisma disconnect", async () => {
  const clock = new TestClock();
  const steps: string[] = [];
  const stuck = deferred<void>();
  const stop = createShutdown({
    stopWorker: () => stuck.promise,
    closeHttp: () => stuck.promise,
    forceHttp: () => { steps.push("force"); },
    disconnect: () => { steps.push("disconnect"); return stuck.promise; },
    report: (event) => steps.push(event),
  }, clock);
  const finished = stop();
  await flush();
  clock.advance(5000);
  await flush();
  assert.deepEqual(steps, ["force", "SHUTDOWN_DEADLINE", "disconnect"]);
  clock.advance(2000);
  assert.equal(await finished, false);
  assert.equal(steps.at(-1), "DISCONNECT_FAILED");
});
