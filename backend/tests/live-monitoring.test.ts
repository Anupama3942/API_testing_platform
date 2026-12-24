import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runCheck } from "../src/monitoring/check-runner";
import { readLivePolicy, publicAddress } from "../src/monitoring/live-destination-policy";
import type { LivePolicy, LiveTarget } from "../src/monitoring/live-destination-policy";
import { createLiveTransport } from "../src/monitoring/live-transport";
import { MonitorChanges } from "../src/monitoring/monitor-changes";
import { MonitoringScheduler } from "../src/monitoring/scheduler";
import type { CheckExecution, DispatchExecution } from "../src/monitoring/contracts";
import { fixtureAddress as address, liveFixture as fixture } from "./live-monitoring-fixture";
import { TestClock, waitForEvent } from "./monitoring-test-clock";

const ipv6 = "2606:4700::1";
const target: LiveTarget = { id: randomUUID(), userId: randomUUID(), url: "https://api.fixture.example.org/ready", method: "GET" };

function config(url = target.url, overrides: Record<string, unknown> = {}) {
  return {
    MONITORING_LIVE_EGRESS: "restricted",
    MONITORING_LIVE_GRANTS_JSON: JSON.stringify([{
      monitorId: target.id, userId: target.userId, url, method: target.method, addresses: [address, ipv6], ...overrides,
    }]),
  };
}

function configure(url = target.url, method = target.method) {
  const policy = readLivePolicy(config(url, { method }));
  assert.ok(policy);
  return policy;
}

const dispatch: DispatchExecution = {
  attemptId: randomUUID(),
  async authorize(_scope, signal) { return { consume: () => signal.throwIfAborted() }; },
};
const execution: CheckExecution = { enforceDeadline() {}, dispatch };
const transportSignal = () => new AbortController().signal;

async function runCompiledStartup(t: TestContext, name: string, entry: string, env: NodeJS.ProcessEnv) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const timing: Record<string, number> = {};
  const child = spawn(process.execPath, ["-e", `
    process.stderr.write("FIXTURE_NODE_READY\\n");
    ${entry}
  `], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "close");
  let stdout = "";
  let stderr = "";
  child.once("spawn", () => { timing.spawnMs = elapsed(); });
  child.once("exit", () => { timing.exitMs = elapsed(); });
  child.once("close", () => { timing.closeMs = elapsed(); });
  child.stdout.once("close", () => { timing.stdoutCloseMs = elapsed(); });
  child.stderr.once("close", () => { timing.stderrCloseMs = elapsed(); });
  child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    stderr += data;
    if (timing.readyMs === undefined && stderr.includes("FIXTURE_NODE_READY\n")) timing.readyMs = elapsed();
    if (timing.initializationMs === undefined && stderr.includes("FIXTURE_INITIALIZATION\n")) timing.initializationMs = elapsed();
    if (timing.rejectionMs === undefined && stderr.includes("LIVE_MONITORING_UNAVAILABLE")) timing.rejectionMs = elapsed();
  });
  try {
    const [code, signal] = await waitForEvent(exited, name, 5000);
    assert.ok(timing.readyMs !== undefined, "Node evaluated the fixture bootstrap");
    return { code, signal, stdout, stderr: stderr.replace("FIXTURE_NODE_READY\n", "").replace("FIXTURE_INITIALIZATION\n", "") };
  } finally {
    t.diagnostic(JSON.stringify({ fixture: name, ...timing, observedMs: elapsed() }));
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    // A process can exit while a pipe is still open. Always reap it and release both pipe handles.
    if (timing.closeMs === undefined) {
      child.stdout.destroy();
      child.stderr.destroy();
      await waitForEvent(exited, `${name} subprocess cleanup`);
    }
  }
}

test("monitoring defaults to off even when live grants are configured", async (t) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...config(), DOTENV_CONFIG_PATH: join(tmpdir(), randomUUID()),
    DATABASE_URL: "postgresql://fixture@127.0.0.1/disposable", JWT_SECRET: "test-only".repeat(8) };
  delete env.MONITORING_MODE;
  const output = await runCompiledStartup(t, "default-off configuration",
    "process.stdout.write(require('./dist/config/env.js').env.MONITORING_MODE)", env);
  assert.equal(output.signal, null);
  assert.equal(output.code, 0);
  assert.equal(output.stdout, "off");
});

test("compiled startup rejects explicit live mode even with valid fixture grants in test mode", async (t) => {
  assert.ok(readLivePolicy(config()));
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...config(), DOTENV_CONFIG_PATH: join(tmpdir(), randomUUID()),
    DATABASE_URL: "postgresql://fixture@127.0.0.1:1/disposable", JWT_SECRET: "test-only".repeat(8),
    MONITORING_MODE: "live", NODE_ENV: "test",
  };
  const output = await runCompiledStartup(t, "live startup rejection", `
    require("node:net").Server.prototype.listen = () => process.exit(91);
    const Module = require("node:module");
    const load = Module._load;
    Module._load = function(name, parent, isMain) {
      const exports = Reflect.apply(load, this, arguments);
      if (name.endsWith("/monitoring/scheduler") || name.endsWith("/monitoring/scheduler.js")) {
        exports.MonitoringScheduler.prototype.start = () => process.exit(92);
      }
      return exports;
    };
    process.stderr.write("FIXTURE_INITIALIZATION\\n");
    require("./dist/server.js");
  `, env);
  assert.equal(output.signal, null);
  assert.equal(output.code, 1, "HTTP binding and scheduler start have distinct exit codes");
  assert.equal(output.stdout, "");
  assert.match(output.stderr, /LIVE_MONITORING_UNAVAILABLE/);
});

test("live operator configuration rejects invalid URLs, unsafe endpoints, scoped mismatches and proxy settings", () => {
  for (const url of ["http://api.fixture.example.org/ready", "https://127.0.0.1/", "https://[::1]/",
    "https://localhost/", "https://host.internal/health", "https://api.fixture.example.org:444/ready",
    "https://api.fixture.example.org:443/ready", "https://user@api.fixture.example.org/ready",
    "https://api.fixture.example.org/ready#x", "https://api.fixture.example.org/ready?",
    "https://api.fixture.example.org/%2e%2e", "https://api.fixture.example.org//ready",
    "https://api.fixture.example.org/a/../ready", "https://API.fixture.example.org/ready",
    "https://api.fixture.example.org/a\\b",
  ]) assert.equal(readLivePolicy(config(url)), null, url);
  assert.equal(readLivePolicy({ ...config(), MONITORING_LIVE_EGRESS: undefined }), null);
  for (const key of [
    "HTTP_PROXY", "https_proxy", "ALL_PROXY", "NO_PROXY", "no_proxy",
    "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  ]) {
    assert.equal(readLivePolicy({ ...config(), [key]: "configured" }), null, key);
  }
  for (const flag of [
    "--use-env-proxy", "--use-openssl-ca", "--use-bundled-ca",
    "--tls-min-v1.0", "--tls-min-v1.1", "--tls-cipher-list=DEFAULT",
  ]) {
    assert.equal(readLivePolicy({ ...config(), NODE_OPTIONS: flag }), null, flag);
  }
  assert.equal(readLivePolicy({ ...config(), NODE_TLS_REJECT_UNAUTHORIZED: "0" }), null);
  assert.equal(readLivePolicy(config(), { allowedHosts: ["httpbin.org"] }), null);
  assert.equal(readLivePolicy(config(), { allowedHosts: [] }), null);
  assert.equal(readLivePolicy(config(), { allowedUrls: ["https://httpbin.org/status/200"] }), null);
  assert.equal(readLivePolicy(config(), { allowedUrls: [] }), null);
  assert.equal(readLivePolicy(config(), { allowedMethods: ["HEAD"] }), null);
  assert.equal(readLivePolicy(config(), { allowedMethods: [] }), null);
  assert.equal(readLivePolicy(config(), { maxGrants: 0 }), null);
  assert.equal(readLivePolicy(config(), { maxGrants: 21 }), null);
  const twoGrants = {
    MONITORING_LIVE_EGRESS: "restricted",
    MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
      { monitorId: target.id, userId: target.userId, url: target.url, method: "GET", addresses: [address] },
      { monitorId: randomUUID(), userId: target.userId, url: target.url, method: "GET", addresses: [address] },
    ]),
  };
  assert.equal(readLivePolicy(twoGrants, { maxGrants: 1 }), null);
  assert.ok(readLivePolicy(twoGrants, { maxGrants: 2 }));
  const urlA = "https://alpha.fixture.example.org/health";
  const urlB = "https://beta.fixture.example.org/";
  const pairEnv = {
    MONITORING_LIVE_EGRESS: "restricted",
    MONITORING_LIVE_GRANTS_JSON: JSON.stringify([
      { monitorId: target.id, userId: target.userId, url: urlA, method: "GET", addresses: [address] },
      { monitorId: randomUUID(), userId: target.userId, url: urlB, method: "HEAD", addresses: [ipv6] },
    ]),
  };
  assert.ok(readLivePolicy(pairEnv, { allowedTargets: [{ url: urlA, method: "GET" }, { url: urlB, method: "HEAD" }] }));
  assert.equal(readLivePolicy(pairEnv, { allowedTargets: [{ url: urlA, method: "HEAD" }, { url: urlB, method: "GET" }] }), null);
  assert.equal(readLivePolicy(pairEnv, { allowedTargets: [] }), null);
  assert.equal(readLivePolicy(pairEnv, { allowedTargets: [{ url: urlA, method: "GET" }, { url: urlA, method: "GET" }] }), null);
  assert.equal(readLivePolicy(pairEnv, { allowedTargets: [{ url: "http://alpha.fixture.example.org/health", method: "GET" }] }), null);
  assert.equal(readLivePolicy(config(target.url, { method: "POST" })), null);
  assert.equal(readLivePolicy(config(target.url, { addresses: ["169.254.169.254"] })), null);
  assert.equal(readLivePolicy(config(target.url, { headers: {} })), null);
  const policy = configure();
  assert.ok(policy.approve({ ...target, interval: 60, timeout: 1000, expectedStatus: 204,
    latestCheck: null, updatedAt: new Date() }));
  for (const edited of [{ id: randomUUID() }, { userId: randomUUID() },
    { url: target.url + "-different" }, { method: "HEAD" as const }]) {
    assert.equal(policy.authorize({ ...target, ...edited }), null);
  }
});

test("public address validation rejects special-use, metadata, and disguised destinations", () => {
  for (const value of ["0.0.0.0", "10.1.2.3", "100.100.100.200", "127.0.0.1", "169.254.169.254", "172.17.0.1",
    "192.168.1.2", "192.0.2.3", "198.18.0.1", "203.0.113.7", "224.1.1.1", "255.255.255.255",
    "168.63.129.16", "::", "::1", "::ffff:127.0.0.1", "::ffff:93.184.215.14", "64:ff9b::7f00:1",
    "fe80::1%eth0", "fe80::1", "fd00:ec2::254", "ff02::1", "2001:db8::1", "2002::1",
    "3fff::1", "0177.0.0.1", "2130706433",
  ]) assert.equal(publicAddress(value), null, value);
  assert.equal(publicAddress(address), address);
  assert.equal(publicAddress("2606:4700:0:0::1"), ipv6);
});

test("GET and HEAD connect to validated IPs, keep the TLS hostname, and discard bodies", async () => {
  for (const method of ["GET", "HEAD"] as const) {
    const f = fixture({ answers: [method === "GET" ? address : ipv6] });
    const request = { ...target, method };
    const checker = createLiveTransport(configure(request.url, method), f.network);
    assert.equal(await checker.check(method, request, transportSignal(), execution), 204);
    assert.equal(f.sockets.length, 1);
    assert.deepEqual(f.sockets[0], { host: method === "GET" ? address : ipv6, port: 443,
      servername: "api.fixture.example.org", rejectUnauthorized: true,
      minVersion: "TLSv1.2", ALPNProtocols: ["http/1.1"] });
    assert.deepEqual({ method: f.requests[0].method, hostname: f.requests[0].hostname,
      path: f.requests[0].path, headers: f.requests[0].headers, limit: f.requests[0].maxHeaderSize,
      agent: f.requests[0].agent },
    { method, hostname: "api.fixture.example.org", path: "/ready",
      headers: { Host: "api.fixture.example.org", Connection: "close" }, limit: 8192, agent: false });
    assert.equal(f.bodiesDiscarded, 1);
    assert.equal(f.closures, 1);
  }
});

test("live transport fails closed without final authorization before resolving a destination", async () => {
  const f = fixture();
  const checker = createLiveTransport(configure(), {
    ...f.network,
    async resolve() { assert.fail("missing dispatch guard must not resolve DNS"); },
  });
  await assert.rejects(checker.check("GET", target, transportSignal()), { message: "DESTINATION_DENIED" });
  assert.equal(f.requests.length, 0);
});

test("authorization and complete DNS validation run before any connection or request", async () => {
  for (const answers of [[], ["169.254.169.254"], [address, "10.3.4.5"], [address, "8.8.4.4"], Array(17).fill(address)]) {
    const f = fixture({ answers });
    await assert.rejects(createLiveTransport(configure(), f.network).check("GET", target, transportSignal(), execution),
      { message: "DESTINATION_DENIED" });
    assert.equal(f.sockets.length, 0);
  }
  const f = fixture();
  const checker = createLiveTransport(configure(), f.network);
  await assert.rejects(checker.check("GET", { ...target, userId: randomUUID() }, transportSignal(), execution),
    { message: "DESTINATION_DENIED" });
  assert.equal(f.sockets.length, 0);
  const dnsFailure = fixture({ dnsFailure: true });
  await assert.rejects(createLiveTransport(configure(), dnsFailure.network).check("GET", target, transportSignal(), execution),
    { message: "DESTINATION_DENIED" });
  assert.equal(dnsFailure.sockets.length, 0);
});

test("a later DNS rebind cannot replace the pinned address or start a second request", async () => {
  const f = fixture();
  let resolutions = 0;
  const checker = createLiveTransport(configure(), {
    ...f.network,
    async resolve() {
      return ++resolutions === 1 ? [address] : ["169.254.169.254"];
    },
  });
  assert.equal(await checker.check("GET", target, transportSignal(), execution), 204);
  assert.equal(resolutions, 1);
  assert.equal(f.sockets[0].host, address);
  await assert.rejects(checker.check("GET", target, transportSignal(), execution), { message: "DESTINATION_DENIED" });
  assert.equal(resolutions, 2);
  assert.equal(f.sockets.length, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.closures, 1);
});

test("private or different peers, wrong ports, TLS failures and revoked dispatch grants send no HTTP", async () => {
  for (const options of [{ peer: "127.0.0.1" }, { peer: ipv6 }, { port: 8443 }, { certificate: false }]) {
    const f = fixture(options);
    await assert.rejects(createLiveTransport(configure(), f.network).check("GET", target, transportSignal(), execution),
      { message: "DESTINATION_DENIED" });
    assert.equal(f.requests.length, 0);
    assert.equal(f.closures, 1);
  }
  const f = fixture();
  const base = configure();
  let authorized = true;
  const policy: LivePolicy = { ...base, authorize: (identity) => authorized ? base.authorize(identity) : null };
  const checker = createLiveTransport(policy, {
    ...f.network, connect(options) {
      authorized = false;
      return f.network.connect(options);
    },
  });
  await assert.rejects(checker.check("GET", target, transportSignal(), execution), { message: "DESTINATION_DENIED" });
  assert.equal(f.requests.length, 0);
  assert.equal(f.closures, 1);
});

test("a grant removed while awaiting a permit prevents local HTTP submission", async () => {
  const f = fixture();
  const base = configure();
  let revoked = false;
  const policy: LivePolicy = { ...base, authorize: (identity) => revoked ? null : base.authorize(identity) };
  const attempt: DispatchExecution = {
    ...dispatch,
    async authorize(scope, signal) {
      revoked = true;
      return dispatch.authorize(scope, signal);
    },
  };
  const checker = createLiveTransport(policy, f.network);
  await assert.rejects(checker.check("GET", target, transportSignal(), { ...execution, dispatch: attempt }),
    { message: "DESTINATION_DENIED" });
  assert.equal(f.requests.length, 0);
  assert.equal(f.closures, 1);
});

test("redirects never count as success or create a second connection", async () => {
  const f = fixture({ status: 302 });
  const outcome = await runCheck(createLiveTransport(configure(), f.network), new TestClock(),
    { method: "GET", expectedStatus: 302, timeout: 5000, target, dispatch }, new AbortController().signal);
  assert.deepEqual(outcome, { status: "DOWN", statusCode: 302, responseTime: 0, errorMessage: "REDIRECT_REFUSED" });
  assert.equal(f.requests.length, 1);
  assert.equal(f.sockets.length, 1);
  assert.equal(f.closures, 1);
});

test("network and malformed responses are sanitized and deadlines close stalled sockets or cancel DNS", async () => {
  const checkOptions = { method: "GET", expectedStatus: 200, timeout: 5000, target, dispatch } as const;
  for (const options of [{ offline: true }, { malformed: true }]) {
    const f = fixture(options);
    assert.deepEqual(await runCheck(createLiveTransport(configure(), f.network), new TestClock(), checkOptions,
      new AbortController().signal), { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "NETWORK_FAILURE" });
    assert.equal(f.closures, 1);
  }

  const clock = new TestClock();
  const stalled = fixture({ stall: true });
  const timeout = runCheck(createLiveTransport(configure(), stalled.network), clock, checkOptions, new AbortController().signal);
  await waitForEvent(stalled.requested.promise, "live request awaiting response headers");
  clock.advance(5000);
  assert.deepEqual(await timeout, { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "TIMEOUT" });
  assert.equal(stalled.closures, 1);

  const resolving = fixture({ blockedDns: true });
  const controller = new AbortController();
  const cancelled = runCheck(createLiveTransport(configure(), resolving.network), clock, checkOptions, controller.signal);
  await waitForEvent(resolving.resolving.promise, "live DNS resolution");
  controller.abort();
  assert.equal(await cancelled, null);
  assert.equal(resolving.sockets.length, 0);
});

test("a delayed timer cannot let HTTP dispatch after the monotonic deadline", async () => {
  let now = 0;
  const f = fixture();
  const transport = createLiveTransport(configure(), {
    ...f.network,
    connect(options) {
      now = 5000;
      return f.network.connect(options);
    },
  });
  const clock = { wallTime: () => now, monotonicTime: () => now, schedule: () => () => {} };
  assert.deepEqual(await runCheck(transport, clock, { method: "GET", expectedStatus: 204, timeout: 5000, target, dispatch },
    new AbortController().signal), { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "TIMEOUT" });
  assert.equal(f.requests.length, 0);
  assert.equal(f.closures, 1);
});

test("stopping the live scheduler waits for its socket and discards cancelled results", async () => {
  const clock = new TestClock();
  const policy = configure();
  const f = fixture({ stall: true });
  const candidate = { ...target, timeout: 5000, expectedStatus: 204, interval: 60, updatedAt: new Date(), latestCheck: null };
  let saved = 0;
  const worker = new MonitoringScheduler({
    clock, policy, transport: createLiveTransport(policy, f.network), changes: new MonitorChanges(clock),
    report: () => {},
    repository: {
      candidates: async () => [candidate],
      isCurrent: async () => true,
      dispatchAuthorization: {
        async authorize(_candidate, scope, signal) { return dispatch.authorize(scope, signal); },
        drain: async () => {},
      },
      reconcile: async () => undefined,
      save: async () => { saved++; return "saved"; },
    },
  });
  try {
    worker.start();
    clock.advance(5000);
    await waitForEvent(f.requested.promise, "live request before shutdown");
    await waitForEvent(worker.stop(), "live worker shutdown");
    assert.equal(f.closures, 1);
    assert.equal(f.requests.length, 1);
    assert.equal(saved, 0);
  } finally {
    await worker.stop();
  }
});

test("scheduler enforces minimum interval and failure backoff floors when configured", async () => {
  const clock = new TestClock();
  const policy = configure();
  const latest = new Date(clock.wallTime() - 10_000);
  const candidate = { ...target, timeout: 5000, expectedStatus: 204, interval: 10, updatedAt: new Date(clock.wallTime() - 100_000), latestCheck: latest };
  let isCurrentCalls = 0;
  const worker = new MonitoringScheduler({
    clock, policy, transport: createLiveTransport(policy, fixture().network), changes: new MonitorChanges(clock),
    minimumIntervalSeconds: 60,
    minimumBackoffMs: 60_000,
    report: () => {},
    repository: {
      candidates: async () => [candidate],
      isCurrent: async () => { isCurrentCalls++; throw new Error("Simulated transient error"); },
      reconcile: async () => undefined,
      save: async () => "saved",
    },
  });
  try {
    worker.start();
    // latestCheck was 10s ago, interval is 10s, but floor is 60s -> must NOT run before +50s.
    clock.advance(45_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isCurrentCalls, 0);

    clock.advance(5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isCurrentCalls, 1);

    // After failure, minimumBackoffMs=60_000 prevents retrying on 5s..20s ticks.
    clock.advance(55_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isCurrentCalls, 1);

    clock.advance(5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isCurrentCalls, 2);
  } finally {
    await worker.stop();
  }
});
