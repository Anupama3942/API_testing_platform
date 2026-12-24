import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { HttpMethod } from "@prisma/client";
import prisma from "../src/config/database";
import { GrantCliError, parseGrantCliArgs, runGrantCli } from "../src/monitoring/grant-cli";

const TEST_HOST = "api.example-corp.org";
const TEST_URL = `https://${TEST_HOST}/v1/health`;
const TEST_PUBLIC_IP = "93.184.216.34"; // Example public IP (never queried over network)

const createdUserIds: string[] = [];

before(async () => {
  await prisma.$connect();
});

after(async () => {
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await prisma.$disconnect();
});

test("grant CLI rejects mutations without --confirm and accepts --dry-run", () => {
  const monitorId = randomUUID();
  const userId = randomUUID();

  assert.throws(
    () =>
      parseGrantCliArgs([
        "create",
        "--monitor-id", monitorId,
        "--user-id", userId,
        "--url", TEST_URL,
        "--method", "GET",
        "--approved-by", "ops-lead",
      ]),
    (err: unknown) => err instanceof GrantCliError && err.code === "CONFIRMATION_REQUIRED",
  );

  assert.throws(
    () => parseGrantCliArgs(["revoke", "--monitor-id", monitorId]),
    (err: unknown) => err instanceof GrantCliError && err.code === "CONFIRMATION_REQUIRED",
  );

  const dryCreate = parseGrantCliArgs([
    "create",
    "--monitor-id", monitorId,
    "--user-id", userId,
    "--url", TEST_URL,
    "--method", "GET",
    "--approved-by", "ops-lead",
    "--dry-run",
  ]);
  assert.equal(dryCreate.dryRun, true);
  assert.equal(dryCreate.confirm, false);
});

test("grant CLI refuses unsafe proxy/TLS environment variables", async () => {
  const lines: string[] = [];
  await assert.rejects(
    () =>
      runGrantCli(["list"], {
        environment: {
          DATABASE_URL: "postgresql://unused:secret@127.0.0.1:5432/none?schema=test_grant_cli",
          HTTPS_PROXY: "http://127.0.0.1:8888",
        },
        stdout: (line) => lines.push(line),
      }),
    (err: unknown) => err instanceof GrantCliError && err.code === "UNSAFE_ENVIRONMENT",
  );
  assert.equal(lines.length, 0);
});

test("grant CLI create, list, inspect, and revoke enforce DNS validation, ownership, and redaction", async () => {
  const owner = await prisma.user.create({
    data: {
      name: "Grant CLI Owner",
      email: `grant-cli-owner-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(owner.id);

  const otherUser = await prisma.user.create({
    data: {
      name: "Grant CLI Other",
      email: `grant-cli-other-${randomUUID()}@example.test`,
      passwordHash: "fixture-hash-not-a-secret",
    },
    select: { id: true },
  });
  createdUserIds.push(otherUser.id);

  const monitor = await prisma.monitor.create({
    data: {
      userId: owner.id,
      name: "Public API Fixture",
      url: TEST_URL,
      method: HttpMethod.GET,
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      isActive: true,
    },
  });

  const outputs: string[] = [];
  const baseEnv = { DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://redacted" };

  // Reject non-public DNS answer (fail closed).
  await assert.rejects(
    () =>
      runGrantCli(
        [
          "create",
          "--monitor-id", monitor.id,
          "--user-id", owner.id,
          "--url", TEST_URL,
          "--method", "GET",
          "--approved-by", "ops-reviewer",
          "--confirm",
        ],
        {
          prisma,
          environment: baseEnv,
          resolveAddresses: async () => [TEST_PUBLIC_IP, "169.254.169.254"],
          stdout: (line) => outputs.push(line),
        },
      ),
    (err: unknown) => err instanceof GrantCliError && err.code === "NON_PUBLIC_DNS_ANSWER",
  );

  // Reject wrong tenant owner.
  await assert.rejects(
    () =>
      runGrantCli(
        [
          "create",
          "--monitor-id", monitor.id,
          "--user-id", otherUser.id,
          "--url", TEST_URL,
          "--method", "GET",
          "--approved-by", "ops-reviewer",
          "--confirm",
        ],
        {
          prisma,
          environment: baseEnv,
          resolveAddresses: async () => [TEST_PUBLIC_IP],
          stdout: (line) => outputs.push(line),
        },
      ),
    (err: unknown) => err instanceof GrantCliError && err.code === "MONITOR_NOT_FOUND",
  );

  // Reject non-canonical/unsafe HTTP URL.
  await assert.rejects(
    () =>
      runGrantCli(
        [
          "create",
          "--monitor-id", monitor.id,
          "--user-id", owner.id,
          "--url", "http://127.0.0.1:8080/internal",
          "--method", "GET",
          "--approved-by", "ops-reviewer",
          "--confirm",
        ],
        {
          prisma,
          environment: baseEnv,
          resolveAddresses: async () => [TEST_PUBLIC_IP],
          stdout: (line) => outputs.push(line),
        },
      ),
    (err: unknown) => err instanceof GrantCliError && err.code === "INVALID_DESTINATION",
  );

  // Reject expired timestamp.
  await assert.rejects(
    () =>
      runGrantCli(
        [
          "create",
          "--monitor-id", monitor.id,
          "--user-id", owner.id,
          "--url", TEST_URL,
          "--method", "GET",
          "--approved-by", "ops-reviewer",
          "--expires-at", "2020-01-01T00:00:00.000Z",
          "--confirm",
        ],
        {
          prisma,
          environment: baseEnv,
          resolveAddresses: async () => [TEST_PUBLIC_IP],
          stdout: (line) => outputs.push(line),
        },
      ),
    (err: unknown) => err instanceof GrantCliError && err.code === "INVALID_EXPIRY",
  );

  // Dry-run does not persist a grant.
  const dryRunResult = await runGrantCli(
    [
      "create",
      "--monitor-id", monitor.id,
      "--user-id", owner.id,
      "--url", TEST_URL,
      "--method", "GET",
      "--approved-by", "ops-reviewer",
      "--dry-run",
    ],
    {
      prisma,
      environment: baseEnv,
      resolveAddresses: async () => [TEST_PUBLIC_IP],
      stdout: (line) => outputs.push(line),
    },
  );
  assert.equal(dryRunResult.dryRun, true);
  assert.equal(await prisma.monitoringGrant.count({ where: { monitorId: monitor.id } }), 0);

  // Valid confirmed create persists the grant and redacts IP + DATABASE_URL from output.
  const created = await runGrantCli(
    [
      "create",
      "--monitor-id", monitor.id,
      "--user-id", owner.id,
      "--url", TEST_URL,
      "--method", "GET",
      "--approved-by", "ops-reviewer",
      "--confirm",
    ],
    {
      prisma,
      environment: baseEnv,
      resolveAddresses: async () => [TEST_PUBLIC_IP],
      stdout: (line) => outputs.push(line),
    },
  );
  assert.equal(created.addressCount, 1);
  assert.equal(created.hostname, TEST_HOST);

  // Duplicate active grant fails cleanly.
  await assert.rejects(
    () =>
      runGrantCli(
        [
          "create",
          "--monitor-id", monitor.id,
          "--user-id", owner.id,
          "--url", TEST_URL,
          "--method", "GET",
          "--approved-by", "ops-reviewer",
          "--confirm",
        ],
        {
          prisma,
          environment: baseEnv,
          resolveAddresses: async () => [TEST_PUBLIC_IP],
          stdout: (line) => outputs.push(line),
        },
      ),
    (err: unknown) => err instanceof GrantCliError && err.code === "GRANT_ALREADY_EXISTS",
  );

  // List and inspect report ACTIVE binding without exposing raw IP or full credentials.
  const listed = await runGrantCli(["list", "--monitor-id", monitor.id], {
    prisma,
    environment: baseEnv,
    stdout: (line) => outputs.push(line),
  });
  assert.equal(listed.count, 1);
  const grants = listed.grants as Array<Record<string, unknown>>;
  assert.equal(grants[0].status, "ACTIVE");
  assert.equal(grants[0].ownerMatches, true);
  assert.equal(grants[0].urlMatchesMonitor, true);
  assert.equal(grants[0].methodMatchesMonitor, true);

  const inspected = await runGrantCli(["inspect", "--monitor-id", monitor.id], {
    prisma,
    environment: baseEnv,
    stdout: (line) => outputs.push(line),
  });
  assert.equal((inspected.grants as Array<Record<string, unknown>>)[0].status, "ACTIVE");

  // Revoke updates state and removes from active list.
  const revoked = await runGrantCli(
    ["revoke", "--monitor-id", monitor.id, "--reason", "SECURITY_DRILL", "--confirm"],
    {
      prisma,
      environment: baseEnv,
      stdout: (line) => outputs.push(line),
    },
  );
  assert.equal(revoked.revoked, true);

  const activeAfter = await runGrantCli(["list", "--monitor-id", monitor.id], {
    prisma,
    environment: baseEnv,
    stdout: (line) => outputs.push(line),
  });
  assert.equal(activeAfter.count, 0);

  // Ensure zero raw IPs or DATABASE_URL appeared in any CLI output line.
  const combined = outputs.join("\n");
  assert.equal(combined.includes(TEST_PUBLIC_IP), false);
  assert.equal(combined.includes("postgresql://"), false);
  if (process.env.DATABASE_URL) {
    assert.equal(combined.includes(process.env.DATABASE_URL), false);
  }
});
