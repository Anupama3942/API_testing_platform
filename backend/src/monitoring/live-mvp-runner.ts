import { CheckSource, PrismaClient } from "@prisma/client";
import { Client } from "pg";
import type { ClientConfig } from "pg";
import { z } from "zod";
import { createCheckRepository } from "./check-repository";
import { ordinaryConfirmationDatabase } from "./confirmation-database";
import { MAX_GRANTS, systemClock } from "./contracts";
import type { Clock, Diagnostic } from "./contracts";
import { LIVE_TIMEOUT_MS, readLivePolicy } from "./live-destination-policy";
import type { LivePolicy, LivePolicyTarget, LiveTarget } from "./live-destination-policy";
import { createLiveTransport } from "./live-transport";
import type { LiveNetwork } from "./live-transport";
import { MonitorChanges } from "./monitor-changes";
import { boundedTransaction } from "./monitor-transaction";
import { MonitoringScheduler } from "./scheduler";
import { createShutdown } from "./shutdown";

export const APPROVED_MVP_HOST = "httpbin.org";
export const APPROVED_MVP_URL = "https://httpbin.org/status/200";
export const APPROVED_MVP_METHOD: LiveTarget["method"] = "GET";
export const APPROVED_MVP_MIN_INTERVAL_SECONDS = 60;
export const APPROVED_MVP_MIN_BACKOFF_MS = 60_000;
export const APPROVED_MVP_DEFAULT_MAX_CHECKS = 5;
export const APPROVED_MVP_MAX_CHECKS_LIMIT = 20;
export const APPROVED_CONFIGURABLE_MAX_CHECKS_LIMIT = 50;

const RUNNER_LOCK_KEY = "live-mvp-runner:local";
const SCHEMA_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d{0,2}$/;

const approvedTargetSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  method: z.enum(["GET", "HEAD"]),
});

export class MvpRunnerError extends Error {
  constructor(
    readonly code:
      | "INVALID_ARGUMENTS"
      | "CONFIRMATION_REQUIRED"
      | "DATABASE_URL_REQUIRED"
      | "PUBLIC_SCHEMA_FORBIDDEN"
      | "MVP_POLICY_INVALID"
      | "RUNNER_LOCK_FAILED"
      | "RUNNER_ALREADY_ACTIVE"
      | "MVP_TARGET_MISMATCH",
  ) {
    super(code);
  }
}

export interface MvpRunnerArgs {
  readonly confirmed: boolean;
  readonly maxChecks: number;
  readonly configurable?: boolean;
}

export interface RunnerLease {
  release(): Promise<void>;
}

export interface MvpRunnerResult {
  readonly exitCode: 0 | 1;
  readonly completedChecks: number;
  readonly savedChecks: number;
  readonly deniedOrFailed: number;
  readonly staleChecks: number;
  readonly cleanShutdown: boolean;
}

export function parseMvpRunnerArgs(argv: readonly string[]): MvpRunnerArgs {
  let confirmed = false;
  let configurable = false;
  let maxChecks: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--confirm-approved-target") {
      confirmed = true;
      continue;
    }
    if (arg === "--configurable") {
      configurable = true;
      continue;
    }
    if (arg === "--max-checks" || arg.startsWith("--max-checks=")) {
      if (maxChecks !== undefined) throw new MvpRunnerError("INVALID_ARGUMENTS");
      const raw = arg === "--max-checks" ? argv[++i] : arg.slice("--max-checks=".length);
      if (!raw || !POSITIVE_INT_PATTERN.test(raw)) throw new MvpRunnerError("INVALID_ARGUMENTS");
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new MvpRunnerError("INVALID_ARGUMENTS");
      }
      maxChecks = parsed;
      continue;
    }
    throw new MvpRunnerError("INVALID_ARGUMENTS");
  }

  if (!confirmed) throw new MvpRunnerError("CONFIRMATION_REQUIRED");
  const resolvedMax = maxChecks ?? APPROVED_MVP_DEFAULT_MAX_CHECKS;
  const ceiling = configurable ? APPROVED_CONFIGURABLE_MAX_CHECKS_LIMIT : APPROVED_MVP_MAX_CHECKS_LIMIT;
  if (resolvedMax > ceiling) throw new MvpRunnerError("INVALID_ARGUMENTS");

  return configurable
    ? { confirmed, maxChecks: resolvedMax, configurable: true }
    : { confirmed, maxChecks: resolvedMax };
}

interface ParsedDatabaseTarget {
  readonly client: ClientConfig;
  readonly schema: string;
  readonly allowLocalPlaintext: boolean;
}

export function parseDisposableDatabaseUrl(databaseUrl: string | undefined): ParsedDatabaseTarget {
  if (!databaseUrl) throw new MvpRunnerError("DATABASE_URL_REQUIRED");
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new MvpRunnerError("DATABASE_URL_REQUIRED");
  }
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.slice(1));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const schema = url.searchParams.get("schema");
  const sslMode = url.searchParams.get("sslmode");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !user ||
    !host ||
    !database ||
    url.hash ||
    url.searchParams.getAll("schema").length > 1 ||
    url.searchParams.getAll("sslmode").length > 1 ||
    ![null, "disable", "prefer", "require"].includes(sslMode)
  ) {
    throw new MvpRunnerError("DATABASE_URL_REQUIRED");
  }
  if (!schema || !SCHEMA_NAME_PATTERN.test(schema) || schema.toLowerCase() === "public") {
    throw new MvpRunnerError("PUBLIC_SCHEMA_FORBIDDEN");
  }
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  return {
    client: {
      user,
      password: () => password,
      host,
      port: Number(url.port || 5432),
      database,
      ssl: sslMode === "disable" ? false : { rejectUnauthorized: true },
      connectionTimeoutMillis: 2000,
      statement_timeout: 2000,
      lock_timeout: 500,
      options: "-c search_path=pg_catalog",
      application_name: "live-mvp-runner",
    },
    schema,
    allowLocalPlaintext: loopback && (sslMode === null || sslMode === "prefer"),
  };
}

class LocalTlsUnavailable extends Error {}

async function connectLockClient(config: ClientConfig): Promise<Client> {
  const client = new Client(config);
  client.on("error", () => {
    // Suppress unhandled socket errors; session loss is handled during lifecycle/unlock.
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    if (error instanceof Error && error.message === "The server does not support SSL connections") {
      throw new LocalTlsUnavailable();
    }
    throw error;
  }
}

export async function acquireRunnerLease(databaseUrl: string): Promise<RunnerLease> {
  const parsed = parseDisposableDatabaseUrl(databaseUrl);
  let client: Client;
  try {
    try {
      client = await connectLockClient(parsed.client);
    } catch (error) {
      if (!parsed.allowLocalPlaintext || !(error instanceof LocalTlsUnavailable)) {
        throw error;
      }
      client = await connectLockClient({ ...parsed.client, ssl: false });
    }
  } catch {
    throw new MvpRunnerError("RUNNER_LOCK_FAILED");
  }

  try {
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1, 0)) AS locked",
      [RUNNER_LOCK_KEY],
    );
    if (result.rows[0]?.locked !== true) {
      await client.end().catch(() => undefined);
      throw new MvpRunnerError("RUNNER_ALREADY_ACTIVE");
    }
  } catch (error) {
    await client.end().catch(() => undefined);
    if (error instanceof MvpRunnerError) throw error;
    throw new MvpRunnerError("RUNNER_LOCK_FAILED");
  }

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await client
        .query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))", [RUNNER_LOCK_KEY])
        .catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}

export function readMvpLivePolicy(environment: NodeJS.ProcessEnv): LivePolicy | null {
  return readLivePolicy(environment, {
    allowedHosts: [APPROVED_MVP_HOST],
    allowedUrls: [APPROVED_MVP_URL],
    allowedMethods: [APPROVED_MVP_METHOD],
    maxGrants: 1,
  });
}

export function readApprovedTargets(environment: NodeJS.ProcessEnv): readonly LivePolicyTarget[] | null {
  const input = environment.MONITORING_LIVE_ALLOWED_TARGETS_JSON ?? "";
  if (!input || input.length > 20_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  const parsed = z.array(approvedTargetSchema).min(1).max(MAX_GRANTS).safeParse(value);
  if (!parsed.success) return null;
  const seen = new Set<string>();
  const targets: LivePolicyTarget[] = [];
  for (const target of parsed.data) {
    const key = `${target.method} ${target.url}`;
    if (seen.has(key)) return null;
    seen.add(key);
    targets.push(Object.freeze({ url: target.url, method: target.method }));
  }
  return Object.freeze(targets);
}

export function readConfigurableLivePolicy(environment: NodeJS.ProcessEnv): LivePolicy | null {
  const allowedTargets = readApprovedTargets(environment);
  if (!allowedTargets) return null;
  return readLivePolicy(environment, {
    allowedTargets,
    maxGrants: MAX_GRANTS,
  });
}

export interface RunLiveMvpOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly maxChecks: number;
  readonly confirmed: boolean;
  readonly configurable?: boolean;
  readonly network?: LiveNetwork;
  readonly clock?: Clock;
  readonly log?: (message: string) => void;
  readonly signalTarget?: {
    addSignalListener(event: "SIGINT" | "SIGTERM", handler: () => void): void;
    removeSignalListener(event: "SIGINT" | "SIGTERM", handler: () => void): void;
  };
}

export async function runLiveMvp(options: RunLiveMvpOptions): Promise<MvpRunnerResult> {
  if (!options.confirmed) throw new MvpRunnerError("CONFIRMATION_REQUIRED");
  const configurable = options.configurable === true;
  const ceiling = configurable ? APPROVED_CONFIGURABLE_MAX_CHECKS_LIMIT : APPROVED_MVP_MAX_CHECKS_LIMIT;
  if (!Number.isInteger(options.maxChecks) || options.maxChecks < 1 || options.maxChecks > ceiling) {
    throw new MvpRunnerError("INVALID_ARGUMENTS");
  }
  const databaseUrl = options.environment.DATABASE_URL;
  parseDisposableDatabaseUrl(databaseUrl);

  const policy = configurable
    ? readConfigurableLivePolicy(options.environment)
    : readMvpLivePolicy(options.environment);
  if (!policy) throw new MvpRunnerError("MVP_POLICY_INVALID");

  const log = options.log ?? ((message: string) => console.log(message));
  const clock = options.clock ?? systemClock;
  const lease = await acquireRunnerLease(databaseUrl!);

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const confirmation = ordinaryConfirmationDatabase(databaseUrl);
  const changes = new MonitorChanges(clock);
  let completedChecks = 0;
  let savedChecks = 0;
  let deniedOrFailed = 0;
  let staleChecks = 0;
  let shutdownRequested = false;

  let resolveDone!: (clean: boolean) => void;
  const finished = new Promise<boolean>((resolve) => {
    resolveDone = resolve;
  });

  const baseRepository = createCheckRepository(prisma, confirmation, CheckSource.LIVE, clock);
  const transport = createLiveTransport(policy, options.network);

  let worker: MonitoringScheduler<LiveTarget> | undefined;
  const report = (category: Diagnostic) => {
    log(`Monitoring: ${category}`);
    if (
      category === "DESTINATION_DENIED" ||
      category === "CHECK_FAILED" ||
      category === "PERSISTENCE_UNCONFIRMED"
    ) {
      deniedOrFailed++;
      recordTerminal();
    }
  };

  const shutdown = createShutdown(
    {
      stopMutations: () => changes.stopMutations(),
      stopWorker: () => worker?.stop() ?? Promise.resolve(),
      closeHttp: () => changes.drainMutations(),
      confirmTransactions: async () => {
        await changes.reconcile(true);
        return !changes.hasQuarantine;
      },
      forceHttp: () => undefined,
      disconnect: async () => {
        try {
          await prisma.$disconnect();
        } finally {
          await lease.release();
        }
      },
      report: (category) => log(`Monitoring: ${category}`),
    },
    clock,
  );

  const requestShutdown = () => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    void shutdown().then(resolveDone);
  };

  const recordTerminal = () => {
    completedChecks++;
    if (completedChecks >= options.maxChecks) {
      queueMicrotask(requestShutdown);
    }
  };

  const onSignal = () => {
    log("LIVE MVP runner shutdown requested");
    requestShutdown();
  };

  const signalTarget = options.signalTarget ?? {
    addSignalListener: (event, handler) => process.on(event, handler),
    removeSignalListener: (event, handler) => process.off(event, handler),
  };

  try {
    await prisma.$connect();

    // Verify every granted monitor matches its exact approved target, owner, active flag, and >= 60s interval.
    const grantedIds = [...policy.monitorIds];
    const targets = await boundedTransaction(prisma, (tx) =>
      tx.monitor.findMany({
        where: { id: { in: grantedIds }, isActive: true },
        select: {
          id: true,
          userId: true,
          url: true,
          method: true,
          interval: true,
          timeout: true,
          expectedStatus: true,
          updatedAt: true,
        },
      }),
    );
    if (targets.length !== grantedIds.length) {
      throw new MvpRunnerError("MVP_TARGET_MISMATCH");
    }
    for (const target of targets) {
      const validLegacyTarget =
        target.url === APPROVED_MVP_URL && target.method === APPROVED_MVP_METHOD;
      if (
        (!configurable && !validLegacyTarget) ||
        target.interval < APPROVED_MVP_MIN_INTERVAL_SECONDS ||
        !policy.authorize({ id: target.id, userId: target.userId, url: target.url, method: target.method })
      ) {
        throw new MvpRunnerError("MVP_TARGET_MISMATCH");
      }
    }

    worker = new MonitoringScheduler({
      repository: {
        ...baseRepository,
        async save(candidate, attemptId, outcome, signal) {
          const result = await baseRepository.save(candidate, attemptId, outcome, signal);
          if (result === "saved") {
            savedChecks++;
            log(`LIVE MVP check recorded (${savedChecks}/${options.maxChecks})`);
          } else {
            staleChecks++;
          }
          recordTerminal();
          return result;
        },
      },
      policy,
      transport,
      maximumTimeout: LIVE_TIMEOUT_MS,
      minimumIntervalSeconds: APPROVED_MVP_MIN_INTERVAL_SECONDS,
      minimumBackoffMs: APPROVED_MVP_MIN_BACKOFF_MS,
      clock,
      changes,
      report,
    });

    signalTarget.addSignalListener("SIGINT", onSignal);
    signalTarget.addSignalListener("SIGTERM", onSignal);

    changes.startMutationRecovery();
    log(
      `LIVE MVP runner started (mode=${configurable ? "configurable" : "httpbin-single"}, targetCount=${grantedIds.length}, maxChecks=${options.maxChecks}, minInterval=60s, maxTimeout=5000ms)`,
    );
    worker.start();

    const cleanShutdown = await finished;
    log(
      `LIVE MVP runner stopped (completed=${completedChecks}, saved=${savedChecks}, stale=${staleChecks}, failedOrDenied=${deniedOrFailed}, clean=${cleanShutdown})`,
    );
    return {
      exitCode: cleanShutdown ? 0 : 1,
      completedChecks,
      savedChecks,
      deniedOrFailed,
      staleChecks,
      cleanShutdown,
    };
  } catch (error) {
    changes.stopMutations();
    await worker?.stop().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    await lease.release();
    throw error;
  } finally {
    signalTarget.removeSignalListener("SIGINT", onSignal);
    signalTarget.removeSignalListener("SIGTERM", onSignal);
  }
}

export async function runCli(argv: readonly string[], environment: NodeJS.ProcessEnv): Promise<0 | 1> {
  try {
    const args = parseMvpRunnerArgs(argv);
    const result = await runLiveMvp({
      environment,
      maxChecks: args.maxChecks,
      confirmed: args.confirmed,
      configurable: args.configurable,
    });
    return result.exitCode;
  } catch (error) {
    console.error(error instanceof MvpRunnerError ? error.code : "LIVE_MVP_RUNNER_FAILED");
    return 1;
  }
}

if (require.main === module) {
  void runCli(process.argv.slice(2), process.env).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
