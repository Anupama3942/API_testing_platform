import { createServer } from "node:http";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { CheckSource, PrismaClient } from "@prisma/client";
import { createCheckRepository } from "./check-repository";
import { ordinaryConfirmationDatabase } from "./confirmation-database";
import { systemClock } from "./contracts";
import type { CheckTransport, Clock, DispatchTarget } from "./contracts";
import { createDatabaseGrantPolicy } from "./grant-store";
import { MonitorChanges } from "./monitor-changes";
import { createWorkerLogger } from "./worker-logger";
import { acquireWorkerLease, DEFAULT_WORKER_LOCK_KEY } from "./worker-policy";
import { createWorkerRuntime, WorkerRuntimeError } from "./worker-runtime";
import type { WorkerMode, WorkerRuntime } from "./worker-runtime";

export class WorkerCliError extends Error {
  constructor(
    readonly code:
      | "INVALID_ARGUMENTS"
      | "DATABASE_URL_REQUIRED"
      | "UNSAFE_ENVIRONMENT"
      | "HEALTH_HOST_FORBIDDEN"
      | "LIVE_ACTIVATION_BLOCKED",
  ) {
    super(code);
  }
}

export interface WorkerCliArgs {
  readonly mode: WorkerMode;
  readonly healthPort: number;
  readonly grantRefreshMs: number;
}

const NON_NEGATIVE_INT = /^(?:0|[1-9]\d{0,4})$/;

function hasUnsafeProxyOrTlsEnv(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([name, value]) => {
    if (!value) return false;
    if (/^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i.test(name)) return true;
    if (name === "NODE_USE_ENV_PROXY" && value !== "0") return true;
    if (name === "NODE_TLS_REJECT_UNAUTHORIZED" && value === "0") return true;
    if (/^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(name)) return true;
    if (
      name === "NODE_OPTIONS" &&
      /--(?:use-env-proxy|use-openssl-ca|use-bundled-ca|tls-min-v1\.[01]|tls-cipher-list)(?:\s|=|$)/i.test(value)
    ) {
      return true;
    }
    return false;
  });
}

export function parseWorkerCliArgs(argv: readonly string[]): WorkerCliArgs {
  let mode: WorkerMode = "simulated";
  let healthPort = 5090;
  let grantRefreshMs = 15_000;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const raw = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length);
      if (raw !== "simulated" && raw !== "controlled-test" && raw !== "gated-live") {
        throw new WorkerCliError("INVALID_ARGUMENTS");
      }
      mode = raw;
      continue;
    }
    if (arg === "--health-port" || arg.startsWith("--health-port=")) {
      const raw = arg === "--health-port" ? argv[++i] : arg.slice("--health-port=".length);
      if (!raw || !NON_NEGATIVE_INT.test(raw)) throw new WorkerCliError("INVALID_ARGUMENTS");
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new WorkerCliError("INVALID_ARGUMENTS");
      }
      healthPort = port;
      continue;
    }
    if (arg === "--grant-refresh-ms" || arg.startsWith("--grant-refresh-ms=")) {
      const raw = arg === "--grant-refresh-ms" ? argv[++i] : arg.slice("--grant-refresh-ms=".length);
      if (!raw || !/^[1-9]\d{2,5}$/.test(raw)) throw new WorkerCliError("INVALID_ARGUMENTS");
      const ms = Number(raw);
      if (!Number.isInteger(ms) || ms < 500 || ms > 300_000) {
        throw new WorkerCliError("INVALID_ARGUMENTS");
      }
      grantRefreshMs = ms;
      continue;
    }
    throw new WorkerCliError("INVALID_ARGUMENTS");
  }

  return { mode, healthPort, grantRefreshMs };
}

export function startWorkerHealthServer(
  worker: WorkerRuntime,
  port: number,
  host = "127.0.0.1",
): Promise<{ server: Server; port: number; close(): Promise<void> }> {
  // Strictly loopback-only so worker health metadata is never exposed directly to external networks.
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new WorkerCliError("HEALTH_HOST_FORBIDDEN");
  }
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const method = req.method ?? "GET";
    const pathname = new URL(req.url ?? "/", `http://${host}`).pathname;

    if (method !== "GET") {
      res.writeHead(405);
      res.end(JSON.stringify({ success: false, message: "Method not allowed" }));
      return;
    }
    if (pathname === "/health" || pathname === "/ready") {
      const snapshot = worker.health();
      const ok = pathname === "/health"
        ? snapshot.state === "READY" && snapshot.isHealthy
        : snapshot.state === "READY" && snapshot.isHealthy;
      res.writeHead(ok ? 200 : 503);
      res.end(JSON.stringify({ success: ok, data: snapshot }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ success: false, message: "Not found" }));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const addr = server.address();
      const boundPort = addr && typeof addr === "object" ? addr.port : port;
      resolve({
        server,
        port: boundPort,
        close: () =>
          new Promise<void>((res, rej) => {
            server.closeAllConnections();
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

const noOutboundSimulatedTransport: CheckTransport<DispatchTarget> = {
  // Safe default for standalone simulated worker CLI: never performs outbound network requests.
  check: async () => 200,
};

export interface StartedWorkerProcess {
  readonly worker: WorkerRuntime;
  readonly healthPort: number;
  readonly refreshGrants: () => Promise<void>;
  stop(): Promise<boolean>;
}

export interface StartWorkerProcessOptions {
  readonly argv?: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly lockKey?: string;
  readonly transport?: CheckTransport<DispatchTarget>;
  readonly clock?: Clock;
  readonly logSink?: (line: string) => void;
  readonly registerSignals?: boolean;
}

export async function startWorkerProcess(
  options: StartWorkerProcessOptions,
): Promise<StartedWorkerProcess> {
  const args = parseWorkerCliArgs(options.argv ?? []);
  const workerId = `worker-${randomUUID()}`;
  const logger = createWorkerLogger(workerId, args.mode, options.logSink);

  // ADR 0004 hard gate: NO environment variable or CLI flag can activate unattended LIVE monitoring.
  // The tested gated-live wiring lives in ./gated-live-wiring.ts and stays unwired here until sign-off.
  if (args.mode === "gated-live") {
    logger.error("worker.error", { category: "LIVE_ACTIVATION_BLOCKED" });
    throw new WorkerCliError("LIVE_ACTIVATION_BLOCKED");
  }

  if (hasUnsafeProxyOrTlsEnv(options.environment)) {
    logger.error("worker.error", { category: "UNSAFE_ENVIRONMENT" });
    throw new WorkerCliError("UNSAFE_ENVIRONMENT");
  }

  const databaseUrl = options.environment.DATABASE_URL;
  if (!databaseUrl) {
    logger.error("worker.error", { category: "DATABASE_URL_REQUIRED" });
    throw new WorkerCliError("DATABASE_URL_REQUIRED");
  }

  const clock = options.clock ?? systemClock;
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const confirmation = ordinaryConfirmationDatabase(databaseUrl);
  const changes = new MonitorChanges(clock);
  let healthServer: { port: number; close(): Promise<void> } | undefined;
  let cancelRefresh: (() => void) | undefined;
  let stopped = false;

  try {
    await prisma.$connect();
    const dbPolicy = await createDatabaseGrantPolicy(prisma);
    const repository = createCheckRepository(prisma, confirmation, CheckSource.SIMULATED, clock);

    const worker = createWorkerRuntime({
      workerId,
      mode: args.mode,
      // Explicitly hardcoded false so env vars cannot bypass ADR 0004 sign-off.
      liveActivationApproved: false,
      repository,
      policy: dbPolicy,
      transport: options.transport ?? noOutboundSimulatedTransport,
      acquireLease: (onLost) =>
        acquireWorkerLease(databaseUrl, options.lockKey ?? DEFAULT_WORKER_LOCK_KEY, onLost),
      disconnect: () => prisma.$disconnect(),
      changes,
      clock,
      onStateChange: (snapshot) => logger.snapshot("worker.state_changed", snapshot),
      onHeartbeat: (snapshot) => logger.snapshot("worker.heartbeat", snapshot),
      onDiagnostic: (category) => logger.warn("worker.diagnostic", { category }),
    });

    logger.info("worker.starting", { activeGrantCount: dbPolicy.activeMonitorIds.length });
    await worker.start();

    healthServer = await startWorkerHealthServer(worker, args.healthPort, "127.0.0.1");
    logger.info("worker.health_server_started", {
      activeGrantCount: worker.health().activeGrantCount,
      state: worker.health().state,
      isHealthy: worker.health().isHealthy,
    });

    const refreshGrants = async () => {
      if (stopped) return;
      try {
        const result = await dbPolicy.refresh();
        for (const revokedId of result.revokedIds) {
          worker.revokeMonitor(revokedId);
        }
        logger.info("worker.grants_refreshed", {
          activeGrantCount: worker.health().activeGrantCount,
          revokedGrantCount: worker.health().revokedGrantCount,
          rejectedGrantCount: result.rejectedCount,
        });
      } catch {
        logger.warn("worker.diagnostic", { category: "GRANT_REFRESH_FAILED" });
      }
    };

    const scheduleRefresh = () => {
      if (stopped) return;
      cancelRefresh = clock.schedule(() => {
        void refreshGrants().finally(scheduleRefresh);
      }, args.grantRefreshMs);
    };
    scheduleRefresh();

    let stopPromise: Promise<boolean> | undefined;
    const stop = () => {
      if (stopPromise) return stopPromise;
      stopped = true;
      cancelRefresh?.();
      logger.info("worker.shutdown_requested");
      stopPromise = (async () => {
        const clean = await worker.stop();
        await healthServer?.close().catch(() => undefined);
        logger.snapshot("worker.stopped", worker.health());
        return clean;
      })();
      return stopPromise;
    };

    if (options.registerSignals !== false) {
      const onSignal = () => {
        void stop().then((clean) => {
          process.exitCode = clean ? 0 : 1;
        });
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }

    return {
      worker,
      healthPort: healthServer.port,
      refreshGrants,
      stop,
    };
  } catch (error) {
    stopped = true;
    cancelRefresh?.();
    await healthServer?.close().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    if (error instanceof WorkerRuntimeError && error.code === "LIVE_ACTIVATION_BLOCKED") {
      throw new WorkerCliError("LIVE_ACTIVATION_BLOCKED");
    }
    const prismaCode =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    if (prismaCode === "P2021" || prismaCode === "P2022") {
      logger.error("worker.error", { category: "DATABASE_SCHEMA_NOT_READY" });
    }
    throw error;
  }
}

if (require.main === module) {
  void startWorkerProcess({
    argv: process.argv.slice(2),
    environment: process.env,
  }).catch((error: unknown) => {
    const code = error instanceof WorkerCliError ? error.code : "WORKER_STARTUP_FAILED";
    console.error(code);
    process.exitCode = 1;
  });
}
