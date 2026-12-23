import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { openSimulationDatabase, verifySimulationDatabase } from "../src/monitoring/simulation-isolation";
import { deferred, waitForEvent } from "./monitoring-test-clock";

// Run explicitly in a non-root Linux container with the isolated fixture socket mounted read-only.
const { PHASE2_PROVISIONER_PASSWORD, ...provisioned } = process.env;
const unverified = { code: "SIMULATION_ISOLATION_UNVERIFIED" };
const signingKey = "fixture-only".repeat(6);

test("verifies the migrated disposable service and rejects an otherwise verified legacy schema", async () => {
  await verifySimulationDatabase(provisioned);
  await assert.rejects(verifySimulationDatabase({ ...provisioned, SIMULATION_DB_NAME: "phase1_unmigrated" }), unverified);
});

test("rejects ordinary database configuration even with valid simulation proof", async () => {
  await assert.rejects(verifySimulationDatabase({
    ...provisioned, DATABASE_URL: "postgresql://ordinary@127.0.0.1/application",
  }), unverified);
});

for (const [description, overrides] of [
  ["missing run marker", { SIMULATION_DB_NAME: "phase1_missing" }],
  ["expired run marker", { SIMULATION_DB_NAME: "phase1_expired" }],
  ["copied run marker", { SIMULATION_DB_NAME: "phase1_copied" }],
  ["mismatched cluster identity", { SIMULATION_DB_CLUSTER_ID: "0" }],
  ["mismatched login role", { SIMULATION_DB_ROLE: "postgres" }],
  ["mismatched socket owner", { SIMULATION_DB_UID: "1" }],
  ["mismatched credentials", { SIMULATION_DB_PASSWORD: "invalid".repeat(8) }],
] as const) {
  test(`rejects ${description}`, async () => {
    await assert.rejects(verifySimulationDatabase({ ...provisioned, ...overrides }), unverified);
  });
}

test("compiled simulated startup fails before opening HTTP when provenance columns are missing", async () => {
  const port = createServer();
  try {
    const listening = once(port, "listening");
    port.listen(0, "127.0.0.1");
    await waitForEvent(listening, "startup-test port reservation");
    const address = port.address();
    assert.ok(address && typeof address !== "string");
    const child = spawn(process.execPath, ["dist/server.js"], {
      env: { ...provisioned, SIMULATION_DB_NAME: "phase1_unmigrated", MONITORING_MODE: "simulated",
        JWT_SECRET: signingKey, PORT: String(address.port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const finished = once(child, "close");
    try {
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const [code] = await waitForEvent(finished, "disabled simulated process exit", 3500);
      assert.equal(code, 1);
      assert.equal(stdout, "");
      assert.equal(stderr.trim(), "SIMULATION_ISOLATION_UNVERIFIED");
    } finally {
      if (child.exitCode === null) child.kill();
      await waitForEvent(finished, "simulated process cleanup");
    }
  } finally {
    await new Promise<void>((resolve) => port.close(() => resolve()));
  }
});

function socketUrl(role: string, password: string, database: string): string {
  return `postgresql://${role}:${encodeURIComponent(password)}@localhost/${database}?host=%2Frun%2Fmonitoring-simulation`;
}

test("a reconnect cannot execute on a previously verified database after its proof is revoked", async () => {
  const name = "phase1_reconnect";
  assert.ok(PHASE2_PROVISIONER_PASSWORD);
  const admin = new PrismaClient({ datasourceUrl: socketUrl("postgres", PHASE2_PROVISIONER_PASSWORD, name) });
  const runtime = await openSimulationDatabase({ ...provisioned, SIMULATION_DB_NAME: name });
  let executed = false;
  try {
    await runtime.$transaction(async (tx) => tx.$queryRaw`SELECT 1`);
    await runtime.close(); // Force the next transaction to obtain a fresh database session.
    await admin.$executeRaw`UPDATE monitoring_isolation.run_proof SET expires_at = now() - interval '1 minute'`;
    await assert.rejects(runtime.$transaction(async () => { executed = true; }), unverified);
    assert.equal(executed, false);
    await admin.$executeRaw`UPDATE monitoring_isolation.run_proof SET expires_at = now() + interval '10 minutes'`;
    await assert.rejects(runtime.$transaction(async () => { executed = true; }), unverified);
    assert.equal(executed, false);
  } finally {
    await admin.$executeRaw`UPDATE monitoring_isolation.run_proof SET expires_at = now() + interval '10 minutes'`
      .finally(() => Promise.all([runtime.close(), admin.$disconnect()]));
  }
});

async function compiledServer(mode: "off" | "simulated", input: NodeJS.ProcessEnv) {
  const socket = createServer();
  let port: number;
  try {
    const listening = once(socket, "listening");
    socket.listen(0, "127.0.0.1");
    await waitForEvent(listening, "reserve disposable API port");
    const address = socket.address();
    assert.ok(address && typeof address !== "string");
    port = address.port;
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  const child = spawn(process.execPath, ["dist/server.js"], {
    env: { ...input, MONITORING_MODE: mode, JWT_SECRET: signingKey, PORT: String(port) },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const ready = deferred<void>();
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    if (stdout.includes("Server running")) ready.resolve();
  });
  const finished = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    try {
      const [code] = await waitForEvent(finished, "compiled API shutdown", 5000);
      assert.equal(code, 0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await waitForEvent(finished, "forced API cleanup");
      }
    }
  };
  try {
    await waitForEvent(Promise.race([ready.promise, finished.then(() => {
      throw new Error("Compiled API exited before startup");
    })]), `compiled ${mode} API startup`, 3500);
    return { stop, origin: `http://127.0.0.1:${port}` };
  } catch (error) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await waitForEvent(finished, "failed API startup cleanup");
    throw error;
  }
}

test("compiled simulation saves labeled data and the same check survives a restart and worker-off startup", async () => {
  const database = await openSimulationDatabase(provisioned);
  const id = randomUUID();
  const owner = randomUUID();
  const url = "https://controlled.test/health";
  let api: Awaited<ReturnType<typeof compiledServer>> | undefined;
  try {
    await database.$transaction(async (tx) => {
      await tx.user.create({ data: { id: owner, email: `${owner}@example.test`, name: "Fixture owner", passwordHash: "fixture-only" } });
      await tx.monitor.create({ data: { id, userId: owner, name: "Controlled fixture", url, interval: 3600 } });
    });
    const grants = JSON.stringify([{
      monitorId: id, userId: owner, url, method: "GET", fixture: { kind: "response", statusCode: 200 },
    }]);
    const read = () => database.$transaction((tx) => tx.monitor.findUniqueOrThrow({
      where: { id, userId: owner }, select: { status: true, statusSource: true, checks: { select: { id: true, source: true } } },
    }));
    api = await compiledServer("simulated", { ...provisioned, MONITORING_GRANTS_JSON: grants });
    const stopWaiting = new AbortController();
    let saved;
    try {
      saved = await waitForEvent((async () => {
        for (;;) {
          const row = await read();
          if (row.checks.length) return row;
          await delay(50, undefined, { signal: stopWaiting.signal });
        }
      })(), "first provenance-bearing worker check", 8500);
    } finally {
      stopWaiting.abort();
    }
    assert.equal(saved.status, "UP");
    assert.equal(saved.statusSource, "SIMULATED");
    assert.equal(saved.checks.length, 1);
    assert.equal(saved.checks[0].source, "SIMULATED");
    await api.stop();
    api = await compiledServer("simulated", { ...provisioned, MONITORING_GRANTS_JSON: grants });
    assert.deepEqual(await read(), saved);
    await api.stop();
    assert.ok(provisioned.SIMULATION_DB_PASSWORD);
    api = await compiledServer("off", {
      DATABASE_URL: socketUrl("phase1_runner", provisioned.SIMULATION_DB_PASSWORD, "phase1_verified"),
    });
    const health = await fetch(`${api.origin}/api/health/database`, { signal: AbortSignal.timeout(1500) });
    assert.equal(health.status, 200);
    const token = jwt.sign({}, signingKey, {
      subject: owner, issuer: "api-monitoring-platform", audience: "api-monitoring-users", expiresIn: "1m",
    });
    const detail = await fetch(`${api.origin}/api/monitors/${id}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500),
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.headers.get("cache-control"), "no-store");
    assert.equal((await detail.json()).data.statusSource, "SIMULATED");
    assert.deepEqual(await read(), saved);
  } finally {
    try {
      if (api) await api.stop();
    } finally {
      await database.$transaction((tx) => tx.user.deleteMany({ where: { id: owner } }))
        .finally(() => database.close());
    }
  }
});
