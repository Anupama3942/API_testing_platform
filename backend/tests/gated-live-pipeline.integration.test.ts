import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import { after, before, test } from "node:test";
import { CheckSource, HttpMethod, IncidentStatus, NotificationEventType } from "@prisma/client";
import prisma, { confirmationDatabase } from "../src/config/database";
import { getMonitorAnalytics } from "../src/services/analytics.service";
import { createGatedLiveWorker } from "../src/monitoring/gated-live-wiring";
import { createOperatorGrant, revokeOperatorGrant } from "../src/monitoring/grant-store";
import type { Clock } from "../src/monitoring/contracts";
import type { LiveNetwork } from "../src/monitoring/live-transport";
import { acquireWorkerLease } from "../src/monitoring/worker-policy";
import { WorkerRuntimeError } from "../src/monitoring/worker-runtime";

const MOCK_HOST = "api.fixture-live.example.org";
const MOCK_URL = `https://${MOCK_HOST}/v1/health`;
const MOCK_PUBLIC_IP = "93.184.216.34"; // Example public IP (never contacted over network)

const createdUserIds: string[] = [];

class DeterministicClock implements Clock {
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
  async fireNextTick() {
    const entries = [...this.timers.entries()].sort((a, b) => a[1].due - b[1].due);
    if (entries.length === 0) return;
    const [id, entry] = entries[0];
    this.timers.delete(id);
    const delta = Math.max(0, entry.due - this.mono);
    this.mono = entry.due;
    this.now += delta;
    entry.fn();
    await new Promise((r) => setImmediate(r));
  }
  advanceOnly(ms: number) {
    this.mono += ms;
    this.now += ms;
  }
}

function createMockLiveNetwork(statusQueue: number[], onRequestDone?: () => void): {
  network: LiveNetwork;
  requestCount(): number;
} {
  let requests = 0;
  const network: LiveNetwork = {
    async resolve(hostname) {
      assert.equal(hostname, MOCK_HOST);
      return [MOCK_PUBLIC_IP];
    },
    connect(options) {
      assert.equal(options.host, MOCK_PUBLIC_IP);
      assert.equal(options.port, 443);
      assert.equal(options.servername, MOCK_HOST);
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.minVersion, "TLSv1.2");

      const sock = new EventEmitter() as EventEmitter & {
        remotePort: number;
        remoteAddress: string;
        authorized: boolean;
        alpnProtocol: string;
        destroyed: boolean;
        destroy(): void;
      };
      sock.remotePort = 443;
      sock.remoteAddress = MOCK_PUBLIC_IP;
      sock.authorized = true;
      sock.alpnProtocol = "http/1.1";
      sock.destroyed = false;
      sock.destroy = () => {
        if (sock.destroyed) return;
        sock.destroyed = true;
        queueMicrotask(() => sock.emit("close"));
      };

      queueMicrotask(() => {
        if (sock.destroyed) return;
        sock.emit("connect");
        queueMicrotask(() => {
          if (sock.destroyed) return;
          sock.emit("secureConnect");
        });
      });

      return sock as unknown as TLSSocket;
    },
    request(options, onResponse) {
      assert.equal(options.hostname, MOCK_HOST);
      assert.equal(options.port, 443);
      assert.equal(options.path, "/v1/health");
      assert.equal(options.method, "GET");
      assert.equal(options.agent, false);

      requests++;
      const statusCode = statusQueue.shift() ?? 200;
      const req = new EventEmitter() as EventEmitter & {
        end(): void;
        destroy(): void;
      };
      let ended = false;
      req.destroy = () => {
        if (ended) return;
        ended = true;
        queueMicrotask(() => req.emit("close"));
      };
      req.end = () => {
        queueMicrotask(() => {
          req.emit("finish");
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number;
            destroy(): void;
          };
          res.statusCode = statusCode;
          res.destroy = () => {
            onRequestDone?.();
          };
          onResponse(res as unknown as IncomingMessage);
        });
      };

      return req as unknown as ClientRequest;
    },
  };

  return { network, requestCount: () => requests };
}

async function waitForCheckCount(monitorId: string, expected: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await prisma.monitorCheck.count({
      where: { monitorId, source: CheckSource.LIVE },
    });
    if (count >= expected) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const finalCount = await prisma.monitorCheck.count({
    where: { monitorId, source: CheckSource.LIVE },
  });
  assert.equal(finalCount, expected, `Timed out waiting for ${expected} LIVE checks (got ${finalCount})`);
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

test("createGatedLiveWorker stays blocked without explicit approval and rejects unsafe env", async () => {
  const noopLease = async () => ({ verify: async () => true, release: async () => undefined });

  await assert.rejects(
    () =>
      createGatedLiveWorker({
        liveActivationApproved: false,
        environment: {},
        prisma,
        confirmation: confirmationDatabase,
        acquireLease: noopLease,
      }),
    (err: unknown) => err instanceof WorkerRuntimeError && err.code === "LIVE_ACTIVATION_BLOCKED",
  );

  await assert.rejects(
    () =>
      createGatedLiveWorker({
        environment: {},
        prisma,
        confirmation: confirmationDatabase,
        acquireLease: noopLease,
      }),
    (err: unknown) => err instanceof WorkerRuntimeError && err.code === "LIVE_ACTIVATION_BLOCKED",
  );

  await assert.rejects(
    () =>
      createGatedLiveWorker({
        liveActivationApproved: true,
        environment: { HTTPS_PROXY: "http://127.0.0.1:8888" },
        prisma,
        confirmation: confirmationDatabase,
        acquireLease: noopLease,
      }),
    (err: unknown) => err instanceof WorkerRuntimeError && err.code === "INVALID_WORKER_CONFIG",
  );
});

test("end-to-end gated LIVE pipeline (mocked transport): checks, analytics, incidents, notifications, preferences, and revocation", async () => {
  const user = await prisma.user.create({
    data: {
      name: "Live Pipeline Owner",
      email: `live-pipeline-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);

  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "Live Fixture API",
      url: MOCK_URL,
      method: HttpMethod.GET,
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
  });

  await createOperatorGrant(prisma, {
    monitorId: monitor.id,
    userId: user.id,
    approvedUrl: MOCK_URL,
    approvedMethod: HttpMethod.GET,
    approvedAddresses: [MOCK_PUBLIC_IP],
    approvedBy: "security-reviewer",
  });

  const clock = new DeterministicClock();
  const { network, requestCount } = createMockLiveNetwork([500, 500, 200, 200, 500, 500]);
  const handle = await createGatedLiveWorker({
    liveActivationApproved: true,
    environment: {},
    prisma,
    confirmation: confirmationDatabase,
    network,
    clock,
    heartbeatIntervalMs: 300_000,
    heartbeatStaleMs: 600_000,
    acquireLease: async () => ({ verify: async () => true, release: async () => undefined }),
  });

  try {
    await handle.worker.start();
    assert.equal(handle.worker.health().state, "READY");

    // Trigger 4 scheduled LIVE checks spaced >= 60s apart: DOWN, DOWN, UP, UP.
    for (let i = 1; i <= 4; i++) {
      // Wait for the scheduler tick to fire; then wait on real DB check persistence (no blind sleep races).
      await clock.fireNextTick();
      await waitForCheckCount(monitor.id, i);
      if (i < 4) {
        // Also step wall time past the 60s minimum interval so the next scan sees the monitor due.
        clock.advanceOnly(61_000);
      }
    }

    assert.equal(requestCount(), 4);

    // 1. Verify LIVE check persistence and monitor statusSource.
    const checks = await prisma.monitorCheck.findMany({
      where: { monitorId: monitor.id },
      orderBy: [{ checkedAt: "asc" }, { id: "asc" }],
    });
    assert.equal(checks.length, 4);
    assert.deepEqual(checks.map((c) => c.source), ["LIVE", "LIVE", "LIVE", "LIVE"]);
    assert.deepEqual(checks.map((c) => c.statusCode), [500, 500, 200, 200]);

    const updatedMonitor = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(updatedMonitor.status, "UP");
    assert.equal(updatedMonitor.statusSource, CheckSource.LIVE);

    // 2. Verify Day 08 analytics provenance separation and UNATTESTED contract.
    const liveAnalytics = await getMonitorAnalytics(user.id, monitor.id, {
      range: "24h",
      source: "LIVE",
    });
    assert.equal(liveAnalytics.provenance.source, "LIVE");
    assert.equal(liveAnalytics.provenance.attestationStatus, "UNATTESTED");
    assert.equal(liveAnalytics.summary.totalChecks, 4);
    assert.equal(liveAnalytics.summary.observedSuccessRate, 50);

    const simAnalytics = await getMonitorAnalytics(user.id, monitor.id, {
      range: "24h",
      source: "SIMULATED",
    });
    assert.equal(simAnalytics.summary.totalChecks, 0);

    // 3. Verify Day 10 incident lifecycle (2 DOWN -> OPEN, 2 UP -> RESOLVED).
    const incidents = await prisma.incident.findMany({
      where: { monitorId: monitor.id },
      orderBy: { startedAt: "asc" },
    });
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].source, CheckSource.LIVE);
    assert.equal(incidents[0].status, IncidentStatus.RESOLVED);
    assert.equal(incidents[0].resolutionReason, "RECOVERED_BY_CHECK");
    assert.equal(incidents[0].failureCount, 2);

    // 4. Verify Day 11 notifications (1 OPENED + 1 RESOLVED, strictly sanitized).
    const notifications = await prisma.notification.findMany({
      where: { userId: user.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    assert.equal(notifications.length, 2);
    assert.deepEqual(
      notifications.map((n) => n.eventType),
      [NotificationEventType.INCIDENT_OPENED, NotificationEventType.INCIDENT_RESOLVED],
    );
    for (const n of notifications) {
      assert.equal(n.message.includes(MOCK_HOST), false);
      assert.equal(n.message.includes(MOCK_PUBLIC_IP), false);
    }

    // 5. Verify Day 12 notification preference suppression on subsequent LIVE OPEN transition.
    await prisma.notificationPreference.create({
      data: {
        userId: user.id,
        incidentOpenedEnabled: false,
        incidentResolvedEnabled: true,
      },
    });

    for (let i = 5; i <= 6; i++) {
      clock.advanceOnly(61_000);
      await clock.fireNextTick();
      await waitForCheckCount(monitor.id, i);
    }

    const openIncidents = await prisma.incident.findMany({
      where: { monitorId: monitor.id, status: IncidentStatus.OPEN },
    });
    assert.equal(openIncidents.length, 1);
    // Notification count stays 2 because incidentOpenedEnabled is false.
    assert.equal(await prisma.notification.count({ where: { userId: user.id } }), 2);

    // 6. Verify DB revocation immediately invalidates LivePolicy reference identity and blocks further requests.
    assert.equal(await revokeOperatorGrant(prisma, monitor.id, "END_TO_END_REVOCATION"), true);
    const refreshed = await handle.refreshGrants();
    assert.ok(refreshed.revokedIds.includes(monitor.id));
    assert.equal(
      handle.livePolicy.authorize({
        id: monitor.id,
        userId: user.id,
        url: MOCK_URL,
        method: HttpMethod.GET,
      }),
      null,
    );

    clock.advanceOnly(61_000);
    await clock.fireNextTick();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(requestCount(), 6);

    // Ensure sanitized health snapshot leaks no hostnames or IPs.
    const healthJson = JSON.stringify(handle.worker.health());
    assert.equal(healthJson.includes(MOCK_HOST), false);
    assert.equal(healthJson.includes(MOCK_PUBLIC_IP), false);
  } finally {
    assert.equal(await handle.worker.stop(), true);
  }
});

test("gated LIVE worker recovers cleanly across restart, preserves advisory lease, enforces >=60s floor, and opens incident", async () => {
  const dbUrl = process.env.DATABASE_URL;
  assert.ok(dbUrl);
  const lockKey = `gated-live-restart:${randomUUID()}`;

  const user = await prisma.user.create({
    data: {
      name: "Live Restart Owner",
      email: `live-restart-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);

  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "Restart Fixture API",
      url: MOCK_URL,
      method: HttpMethod.GET,
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
  });

  await createOperatorGrant(prisma, {
    monitorId: monitor.id,
    userId: user.id,
    approvedUrl: MOCK_URL,
    approvedMethod: HttpMethod.GET,
    approvedAddresses: [MOCK_PUBLIC_IP],
    approvedBy: "security-reviewer",
  });

  const clock = new DeterministicClock();
  const net1 = createMockLiveNetwork([500]);
  const w1 = await createGatedLiveWorker({
    liveActivationApproved: true,
    environment: {},
    prisma,
    confirmation: confirmationDatabase,
    network: net1.network,
    clock,
    heartbeatIntervalMs: 300_000,
    heartbeatStaleMs: 600_000,
    acquireLease: (onLost) => acquireWorkerLease(dbUrl, lockKey, onLost),
  });

  await w1.worker.start();
  await clock.fireNextTick();
  await waitForCheckCount(monitor.id, 1);
  assert.equal(net1.requestCount(), 1);
  assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
  // Stop cleanly and release PostgreSQL advisory lease.
  assert.equal(await w1.worker.stop(), true);

  // Restart replacement worker with same lock key only 30s later (< 60s floor).
  clock.advanceOnly(30_000);
  const net2 = createMockLiveNetwork([500]);
  const w2 = await createGatedLiveWorker({
    liveActivationApproved: true,
    environment: {},
    prisma,
    confirmation: confirmationDatabase,
    network: net2.network,
    clock,
    heartbeatIntervalMs: 300_000,
    heartbeatStaleMs: 600_000,
    acquireLease: (onLost) => acquireWorkerLease(dbUrl, lockKey, onLost),
  });

  try {
    await w2.worker.start();
    assert.equal(w2.worker.health().state, "READY");

    // Scan at +30s must NOT dispatch a second check before 60s elapses.
    await clock.fireNextTick();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(net2.requestCount(), 0);
    assert.equal(await prisma.monitorCheck.count({ where: { monitorId: monitor.id, source: CheckSource.LIVE } }), 1);

    // Advance past 60s total (+35s more -> +65s); second DOWN check opens LIVE incident + notification.
    clock.advanceOnly(35_000);
    await clock.fireNextTick();
    await waitForCheckCount(monitor.id, 2);
    assert.equal(net2.requestCount(), 1);

    const incidents = await prisma.incident.findMany({ where: { monitorId: monitor.id } });
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].source, CheckSource.LIVE);
    assert.equal(incidents[0].status, IncidentStatus.OPEN);

    const notifications = await prisma.notification.findMany({ where: { userId: user.id } });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].eventType, NotificationEventType.INCIDENT_OPENED);
  } finally {
    assert.equal(await w2.worker.stop(), true);
  }
});
