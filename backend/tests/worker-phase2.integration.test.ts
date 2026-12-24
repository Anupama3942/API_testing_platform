import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Prisma } from "@prisma/client";

import prisma from "../src/config/database";
import {
  createDatabaseGrantPolicy,
  createOperatorGrant,
  loadActiveGrants,
  revokeOperatorGrant,
} from "../src/monitoring/grant-store";
import { startWorkerProcess } from "../src/monitoring/worker-entrypoint";

const createdUserIds: string[] = [];

async function createOwnerWithMonitor(url = "https://approved-fixture.example.org/status") {
  const user = await prisma.user.create({
    data: {
      name: "Grant Test Owner",
      email: `grant-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(user.id);
  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "Approved Target",
      url,
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
  });
  return { userId: user.id, monitor };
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

test("monitoring_grants enforces unique active grant, CHECK constraints, and cascade delete", async () => {
  const { userId, monitor } = await createOwnerWithMonitor();
  const publicIp = "93.184.216.34"; // RFC-safe public example IP (not queried)

  const g1 = await createOperatorGrant(prisma, {
    monitorId: monitor.id,
    userId,
    approvedUrl: monitor.url,
    approvedMethod: "GET",
    approvedAddresses: [publicIp],
    approvedBy: "operator-qa",
  });
  assert.ok(g1.id);

  // Duplicate active grant for same monitor blocked by partial unique index
  await assert.rejects(
    prisma.monitoringGrant.create({
      data: {
        monitorId: monitor.id,
        userId,
        approvedUrl: monitor.url,
        approvedMethod: "GET",
        approvedAddresses: [publicIp],
        approvedBy: "operator-qa",
      },
    }),
    (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002",
  );

  // Non-public IP rejected by createOperatorGrant
  const { userId: u2, monitor: m2 } = await createOwnerWithMonitor();
  await assert.rejects(
    createOperatorGrant(prisma, {
      monitorId: m2.id,
      userId: u2,
      approvedUrl: m2.url,
      approvedMethod: "GET",
      approvedAddresses: ["169.254.169.254"],
      approvedBy: "operator-qa",
    }),
    { code: "GRANT_INVALID" },
  );

  // CHECK constraint rejects empty approvedAddresses
  await assert.rejects(
    prisma.monitoringGrant.create({
      data: {
        monitorId: m2.id,
        userId: u2,
        approvedUrl: m2.url,
        approvedMethod: "GET",
        approvedAddresses: [],
        approvedBy: "operator-qa",
      },
    }),
  );

  // Deleting monitor cascades grants cleanly
  await prisma.monitor.delete({ where: { id: monitor.id } });
  assert.equal(await prisma.monitoringGrant.count({ where: { monitorId: monitor.id } }), 0);
});

test("grant store fails closed on expired, revoked, tenant-mismatched, and URL-mismatched grants", async () => {
  const publicIp = "93.184.216.34";
  const tenantA = await createOwnerWithMonitor("https://alpha.example.org/health");
  const tenantB = await createOwnerWithMonitor("https://beta.example.org/health");

  // Expired grant
  await prisma.monitoringGrant.create({
    data: {
      monitorId: tenantA.monitor.id,
      userId: tenantA.userId,
      approvedUrl: tenantA.monitor.url,
      approvedMethod: "GET",
      approvedAddresses: [publicIp],
      approvedBy: "operator-qa",
      approvedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000),
    },
  });

  // Tenant-mismatched forged grant (Tenant B userId pointing to Tenant B monitor but mismatched URL)
  await prisma.monitoringGrant.create({
    data: {
      monitorId: tenantB.monitor.id,
      userId: tenantA.userId, // wrong owner!
      approvedUrl: tenantB.monitor.url,
      approvedMethod: "GET",
      approvedAddresses: [publicIp],
      approvedBy: "operator-qa",
    },
  });

  const loaded = await loadActiveGrants(prisma);
  assert.equal(loaded.grants.has(tenantA.monitor.id), false);
  assert.equal(loaded.grants.has(tenantB.monitor.id), false);
  assert.ok(loaded.rejectedCount >= 2);

  // URL drift after grant approval also fails closed
  const tenantC = await createOwnerWithMonitor("https://gamma.example.org/health");
  await createOperatorGrant(prisma, {
    monitorId: tenantC.monitor.id,
    userId: tenantC.userId,
    approvedUrl: tenantC.monitor.url,
    approvedMethod: "GET",
    approvedAddresses: [publicIp],
    approvedBy: "operator-qa",
  });
  const policy = await createDatabaseGrantPolicy(prisma);
  assert.ok(policy.getGrant(tenantC.monitor.id));

  await prisma.monitor.update({
    where: { id: tenantC.monitor.id },
    data: { url: "https://gamma.example.org/changed" },
  });
  const refreshed = await policy.refresh();
  assert.ok(refreshed.revokedIds.includes(tenantC.monitor.id));
  assert.equal(policy.getGrant(tenantC.monitor.id), undefined);
});

test("standalone worker CLI serves sanitized health, revokes grants on refresh, blocks concurrent worker, and recovers cleanly", async () => {
  const dbUrl = process.env.DATABASE_URL;
  assert.ok(dbUrl);
  const lockKey = `worker-cli-test:${randomUUID()}`;
  const publicIp = "93.184.216.34";
  const { userId, monitor } = await createOwnerWithMonitor("https://cli-fixture.example.org/health");
  await createOperatorGrant(prisma, {
    monitorId: monitor.id,
    userId,
    approvedUrl: monitor.url,
    approvedMethod: "GET",
    approvedAddresses: [publicIp],
    approvedBy: "operator-qa",
  });

  const logs: string[] = [];
  const proc = await startWorkerProcess({
    argv: ["--mode", "simulated", "--health-port", "0", "--grant-refresh-ms", "60000"],
    environment: { DATABASE_URL: dbUrl },
    lockKey,
    logSink: (line) => logs.push(line),
    registerSignals: false,
  });

  try {
    // Health & ready endpoints return 200 + no-store + sanitized payload (zero URL/IP leaks)
    const healthRes = await fetch(`http://127.0.0.1:${proc.healthPort}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("cache-control"), "no-store");
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes("cli-fixture.example.org"));
    assert.ok(!healthText.includes(publicIp));
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.data.state, "READY");
    assert.equal(healthJson.data.isHealthy, true);
    assert.ok(healthJson.data.activeGrantCount >= 1);

    const readyRes = await fetch(`http://127.0.0.1:${proc.healthPort}/ready`);
    assert.equal(readyRes.status, 200);
    const badRes = await fetch(`http://127.0.0.1:${proc.healthPort}/unknown`);
    assert.equal(badRes.status, 404);
    const postRes = await fetch(`http://127.0.0.1:${proc.healthPort}/health`, { method: "POST" });
    assert.equal(postRes.status, 405);

    // Second concurrent worker fails closed with WORKER_ALREADY_ACTIVE
    await assert.rejects(
      () =>
        startWorkerProcess({
          argv: ["--mode", "simulated", "--health-port", "0"],
          environment: { DATABASE_URL: dbUrl },
          lockKey,
          logSink: () => undefined,
          registerSignals: false,
        }),
      { code: "WORKER_ALREADY_ACTIVE" },
    );

    // DB-level revocation immediately revokes monitor on refresh
    assert.equal(await revokeOperatorGrant(prisma, monitor.id, "TEST_REVOKE"), true);
    await proc.refreshGrants();
    assert.equal(proc.worker.health().revokedGrantCount >= 1, true);

    // Logs contain zero URLs or IPs
    for (const line of logs) {
      assert.ok(!line.includes("cli-fixture.example.org"));
      assert.ok(!line.includes(publicIp));
    }
  } finally {
    assert.equal(await proc.stop(), true);
  }

  // Crash/shutdown recovery: replacement worker acquires lock immediately
  const proc2 = await startWorkerProcess({
    argv: ["--mode", "simulated", "--health-port", "0", "--grant-refresh-ms", "60000"],
    environment: { DATABASE_URL: dbUrl },
    lockKey,
    logSink: () => undefined,
    registerSignals: false,
  });
  assert.equal(proc2.worker.health().state, "READY");
  assert.equal(await proc2.stop(), true);
});
