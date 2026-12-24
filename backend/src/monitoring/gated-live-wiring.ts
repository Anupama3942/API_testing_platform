import { CheckSource } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import { createCheckRepository } from "./check-repository";
import type { ConfirmationDatabase } from "./confirmation-database";
import { systemClock } from "./contracts";
import type { Clock } from "./contracts";
import { createDatabaseGrantPolicy, createDatabaseLivePolicy } from "./grant-store";
import type { DatabaseGrantPolicy } from "./grant-store";
import type { LivePolicy } from "./live-destination-policy";
import { createLiveTransport } from "./live-transport";
import type { LiveNetwork } from "./live-transport";
import { MonitorChanges } from "./monitor-changes";
import type { WorkerLease } from "./worker-policy";
import { createWorkerRuntime, WorkerRuntimeError } from "./worker-runtime";
import type { WorkerErrorCategory, WorkerHealthSnapshot, WorkerRuntime } from "./worker-runtime";

export interface GatedLiveWorkerOptions {
  readonly workerId?: string;
  /**
   * Hard ADR 0004 activation gate. Must be explicitly true; defaults to false.
   * The deployable CLI (`worker-entrypoint.ts`) and Express API keep this disabled.
   */
  readonly liveActivationApproved?: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly prisma: PrismaClient;
  readonly confirmation: ConfirmationDatabase;
  readonly dbPolicy?: DatabaseGrantPolicy;
  readonly network?: LiveNetwork;
  readonly acquireLease: (onLost: () => void) => Promise<WorkerLease>;
  readonly disconnect?: () => Promise<void>;
  readonly changes?: MonitorChanges;
  readonly clock?: Clock;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatStaleMs?: number;
  readonly onStateChange?: (snapshot: WorkerHealthSnapshot) => void;
  readonly onHeartbeat?: (snapshot: WorkerHealthSnapshot) => void;
  readonly onDiagnostic?: (category: WorkerErrorCategory) => void;
}

export interface GatedLiveWorkerHandle {
  readonly worker: WorkerRuntime;
  readonly dbPolicy: DatabaseGrantPolicy;
  readonly livePolicy: LivePolicy;
  refreshGrants(now?: Date): Promise<{ revokedIds: string[]; activeCount: number; rejectedCount: number }>;
  revokeMonitor(monitorId: string): boolean;
  revokeAll(): number;
}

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

/**
 * Wires the complete automatic LIVE monitoring pipeline behind the ADR 0004 gate:
 *   DatabaseGrantPolicy -> reference-stable LivePolicy (revocation-aware)
 *   -> createLiveTransport (DNS pinning + TLS + single-use dispatch permit)
 *   -> CheckRepository(CheckSource.LIVE) (atomic check + incident + notification)
 *   -> WorkerRuntime(mode: "gated-live")
 *
 * Never imported by app.ts, server.ts, or the active CLI path in worker-entrypoint.ts.
 */
export async function createGatedLiveWorker(
  options: GatedLiveWorkerOptions,
): Promise<GatedLiveWorkerHandle> {
  if (options.liveActivationApproved !== true) {
    throw new WorkerRuntimeError("LIVE_ACTIVATION_BLOCKED");
  }
  if (hasUnsafeProxyOrTlsEnv(options.environment)) {
    throw new WorkerRuntimeError("INVALID_WORKER_CONFIG");
  }

  const clock = options.clock ?? systemClock;
  const changes = options.changes ?? new MonitorChanges(clock);
  const dbPolicy = options.dbPolicy ?? await createDatabaseGrantPolicy(options.prisma, { now: () => new Date(clock.wallTime()) });

  const localRevoked = new Set<string>();
  let allLocallyRevoked = false;
  const isRevoked = (monitorId: string): boolean => allLocallyRevoked || localRevoked.has(monitorId);

  const livePolicy = createDatabaseLivePolicy(dbPolicy, {
    now: () => new Date(clock.wallTime()),
    isRevoked,
  });

  // Attach dispatchAuthorization automatically via CheckSource.LIVE.
  const repository = createCheckRepository(options.prisma, options.confirmation, CheckSource.LIVE, clock);
  const transport = createLiveTransport(livePolicy, options.network);

  const worker = createWorkerRuntime({
    workerId: options.workerId,
    mode: "gated-live",
    liveActivationApproved: true,
    repository,
    policy: livePolicy,
    transport,
    acquireLease: (onLost) =>
      options.acquireLease(() => {
        allLocallyRevoked = true;
        onLost();
      }),
    disconnect: options.disconnect,
    changes,
    clock,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    heartbeatStaleMs: options.heartbeatStaleMs,
    onStateChange: options.onStateChange,
    onHeartbeat: options.onHeartbeat,
    onDiagnostic: options.onDiagnostic,
  });

  const revokeMonitor = (monitorId: string): boolean => {
    localRevoked.add(monitorId);
    return worker.revokeMonitor(monitorId);
  };

  const revokeAll = (): number => {
    allLocallyRevoked = true;
    return worker.revokeAll();
  };

  const refreshGrants = async (now?: Date) => {
    const result = await dbPolicy.refresh(now);
    for (const revokedId of result.revokedIds) {
      localRevoked.add(revokedId);
      worker.revokeMonitor(revokedId);
    }
    return result;
  };

  return {
    worker,
    dbPolicy,
    livePolicy,
    refreshGrants,
    revokeMonitor,
    revokeAll,
  };
}
