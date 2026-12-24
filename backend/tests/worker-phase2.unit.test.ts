import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseWorkerCliArgs,
  startWorkerHealthServer,
  startWorkerProcess,
  WorkerCliError,
} from "../src/monitoring/worker-entrypoint";
import { createWorkerLogger } from "../src/monitoring/worker-logger";
import type { WorkerHealthSnapshot } from "../src/monitoring/worker-runtime";

test("worker logger outputs structured JSON using strict allowlist without leaking secrets", () => {
  const lines: string[] = [];
  const logger = createWorkerLogger("worker-1", "simulated", (line) => lines.push(line));
  logger.info("worker.state_changed", {
    state: "READY",
    isHealthy: true,
    activeGrantCount: 2,
    category: "OK_STATE",
    ...({
      url: "https://secret.example.test/api?token=never-log",
      ip: "203.0.113.10",
      token: "Bearer super-secret",
    } as Record<string, unknown>),
  });
  logger.warn("worker.diagnostic", {
    category: "https://bad-category-with-url",
  });

  assert.equal(lines.length, 2);
  assert.ok(!lines[0].includes("secret.example.test"));
  assert.ok(!lines[0].includes("203.0.113.10"));
  assert.ok(!lines[0].includes("super-secret"));
  const parsed1 = JSON.parse(lines[0]);
  assert.equal(parsed1.event, "worker.state_changed");
  assert.equal(parsed1.state, "READY");
  assert.equal(parsed1.category, "OK_STATE");

  const parsed2 = JSON.parse(lines[1]);
  assert.equal(parsed2.category, undefined);
});

test("parseWorkerCliArgs validates mode, healthPort, and grantRefreshMs strictly", () => {
  assert.deepEqual(parseWorkerCliArgs([]), {
    mode: "simulated",
    healthPort: 5090,
    grantRefreshMs: 15_000,
  });
  assert.deepEqual(
    parseWorkerCliArgs(["--mode", "controlled-test", "--health-port=0", "--grant-refresh-ms", "1000"]),
    { mode: "controlled-test", healthPort: 0, grantRefreshMs: 1000 },
  );
  assert.throws(() => parseWorkerCliArgs(["--mode", "live"]), { code: "INVALID_ARGUMENTS" });
  assert.throws(() => parseWorkerCliArgs(["--unknown-flag"]), { code: "INVALID_ARGUMENTS" });
  assert.throws(() => parseWorkerCliArgs(["--grant-refresh-ms", "100"]), { code: "INVALID_ARGUMENTS" });
});

test("gated-live mode stays blocked even when bypass-like environment variables are set", async () => {
  const logs: string[] = [];
  await assert.rejects(
    () =>
      startWorkerProcess({
        argv: ["--mode", "gated-live", "--health-port", "0"],
        environment: {
          DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5432/unused?schema=unused",
          MONITORING_LIVE_EGRESS: "restricted",
          LIVE_ACTIVATION_APPROVED: "true",
          MONITORING_MODE: "live",
        },
        logSink: (line) => logs.push(line),
        registerSignals: false,
      }),
    (err: unknown) => err instanceof WorkerCliError && err.code === "LIVE_ACTIVATION_BLOCKED",
  );
  assert.ok(logs.some((l) => l.includes("LIVE_ACTIVATION_BLOCKED")));
});

test("worker entrypoint rejects unsafe proxy or TLS override environment variables", async () => {
  await assert.rejects(
    () =>
      startWorkerProcess({
        argv: ["--mode", "simulated", "--health-port", "0"],
        environment: {
          DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5432/unused?schema=unused",
          HTTPS_PROXY: "http://127.0.0.1:8080",
        },
        logSink: () => undefined,
        registerSignals: false,
      }),
    { code: "UNSAFE_ENVIRONMENT" },
  );
  await assert.rejects(
    () =>
      startWorkerProcess({
        argv: ["--mode", "simulated", "--health-port", "0"],
        environment: {
          DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5432/unused?schema=unused",
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
        },
        logSink: () => undefined,
        registerSignals: false,
      }),
    { code: "UNSAFE_ENVIRONMENT" },
  );
});

test("health server strictly forbids non-loopback bind addresses", () => {
  const fakeWorker = {
    workerId: "w-1",
    start: async () => undefined,
    stop: async () => true,
    revokeMonitor: () => false,
    revokeAll: () => 0,
    health: (): WorkerHealthSnapshot => ({
      workerId: "w-1",
      mode: "simulated",
      state: "READY",
      startedAt: null,
      lastHeartbeatAt: null,
      heartbeatAgeMs: null,
      isHealthy: true,
      activeGrantCount: 0,
      revokedGrantCount: 0,
      lastErrorCategory: null,
      counters: {
        savedChecks: 0,
        staleChecks: 0,
        deniedOrFailed: 0,
        scanFailures: 0,
        consecutiveScanFailures: 0,
      },
      quarantineActive: false,
      cleanShutdown: null,
    }),
  };
  assert.throws(
    () => startWorkerHealthServer(fakeWorker, 0, "0.0.0.0"),
    { code: "HEALTH_HOST_FORBIDDEN" },
  );
});
