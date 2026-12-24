import { randomUUID } from "node:crypto";
import type { CheckRepository } from "./check-repository";
import { systemClock } from "./contracts";
import type { CheckTransport, Clock, Diagnostic, DispatchTarget } from "./contracts";
import type { DestinationPolicy } from "./destination-policy";
import { LIVE_TIMEOUT_MS } from "./live-destination-policy";
import { MonitorChanges } from "./monitor-changes";
import { MonitoringScheduler } from "./scheduler";
import { createShutdown } from "./shutdown";
import { createRevocablePolicy } from "./worker-policy";
import type { RevocableDestinationPolicy, WorkerLease } from "./worker-policy";

export const WORKER_MIN_INTERVAL_SECONDS = 60;
export const WORKER_MIN_BACKOFF_MS = 60_000;
export const WORKER_MAX_TIMEOUT_MS = LIVE_TIMEOUT_MS;
export const WORKER_DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
export const WORKER_DEFAULT_HEARTBEAT_STALE_MS = 30_000;
export const WORKER_DEFAULT_DEGRADED_SCAN_THRESHOLD = 3;

export type WorkerState = "STARTING" | "READY" | "DEGRADED" | "STOPPING" | "STOPPED";
export type WorkerMode = "controlled-test" | "simulated" | "gated-live";
export type WorkerErrorCategory =
  | Diagnostic
  | "LEASE_LOST"
  | "HEARTBEAT_FAILED"
  | "STARTUP_FAILED";

export class WorkerRuntimeError extends Error {
  constructor(
    readonly code:
      | "INVALID_WORKER_CONFIG"
      | "LIVE_ACTIVATION_BLOCKED"
      | "WORKER_ALREADY_STOPPED"
      | "TARGET_VALIDATION_FAILED",
  ) {
    super(code);
  }
}

export interface WorkerCounters {
  readonly savedChecks: number;
  readonly staleChecks: number;
  readonly deniedOrFailed: number;
  readonly scanFailures: number;
  readonly consecutiveScanFailures: number;
}

/**
 * Sanitized worker health payload safe for logs and future health endpoints.
 * Never includes URLs, IPs, credentials, tokens, or stack traces.
 */
export interface WorkerHealthSnapshot {
  readonly workerId: string;
  readonly mode: WorkerMode;
  readonly state: WorkerState;
  readonly startedAt: string | null;
  readonly lastHeartbeatAt: string | null;
  readonly heartbeatAgeMs: number | null;
  readonly isHealthy: boolean;
  readonly activeGrantCount: number;
  readonly revokedGrantCount: number;
  readonly lastErrorCategory: WorkerErrorCategory | null;
  readonly counters: WorkerCounters;
  readonly quarantineActive: boolean;
  readonly cleanShutdown: boolean | null;
}

export interface WorkerRuntimeOptions<T extends DispatchTarget> {
  readonly workerId?: string;
  readonly mode: WorkerMode;
  /**
   * Required true only after independent egress verification and ADR 0004 sign-off.
   * Remains false by default so unattended LIVE checks stay blocked.
   */
  readonly liveActivationApproved?: boolean;
  readonly repository: CheckRepository;
  readonly policy: DestinationPolicy<T>;
  readonly transport: CheckTransport<T>;
  readonly acquireLease: (onLost: () => void) => Promise<WorkerLease>;
  readonly validateTargets?: () => Promise<boolean>;
  readonly disconnect?: () => Promise<void>;
  readonly changes?: MonitorChanges;
  readonly clock?: Clock;
  readonly minimumIntervalSeconds?: number;
  readonly minimumBackoffMs?: number;
  readonly maximumTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatStaleMs?: number;
  readonly degradedScanFailureThreshold?: number;
  readonly onStateChange?: (snapshot: WorkerHealthSnapshot) => void;
  readonly onHeartbeat?: (snapshot: WorkerHealthSnapshot) => void;
  readonly onDiagnostic?: (category: WorkerErrorCategory) => void;
}

export interface WorkerRuntime {
  readonly workerId: string;
  start(): Promise<void>;
  stop(): Promise<boolean>;
  health(): WorkerHealthSnapshot;
  revokeMonitor(monitorId: string): boolean;
  revokeAll(): number;
}

/**
 * Dedicated automatic monitoring worker lifecycle manager.
 *
 * State machine:
 *   STOPPED -> STARTING -> READY <-> DEGRADED -> STOPPING -> STOPPED
 *   STARTING -> STOPPING -> STOPPED (on startup failure)
 *
 * Lease loss transitions READY -> DEGRADED, revokes all active grants immediately,
 * and never auto-recovers back to READY (fails closed until clean restart).
 */
export function createWorkerRuntime<T extends DispatchTarget>(
  options: WorkerRuntimeOptions<T>,
): WorkerRuntime {
  const minimumIntervalSeconds = options.minimumIntervalSeconds ?? WORKER_MIN_INTERVAL_SECONDS;
  const minimumBackoffMs = options.minimumBackoffMs ?? WORKER_MIN_BACKOFF_MS;
  const maximumTimeoutMs = options.maximumTimeoutMs ?? WORKER_MAX_TIMEOUT_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? WORKER_DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatStaleMs = options.heartbeatStaleMs ?? WORKER_DEFAULT_HEARTBEAT_STALE_MS;
  const degradedThreshold =
    options.degradedScanFailureThreshold ?? WORKER_DEFAULT_DEGRADED_SCAN_THRESHOLD;

  if (
    !Number.isInteger(minimumIntervalSeconds) || minimumIntervalSeconds < WORKER_MIN_INTERVAL_SECONDS ||
    !Number.isInteger(minimumBackoffMs) || minimumBackoffMs < WORKER_MIN_BACKOFF_MS ||
    !Number.isInteger(maximumTimeoutMs) || maximumTimeoutMs < 1 || maximumTimeoutMs > WORKER_MAX_TIMEOUT_MS ||
    !Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 10 ||
    !Number.isInteger(heartbeatStaleMs) || heartbeatStaleMs < heartbeatIntervalMs ||
    !Number.isInteger(degradedThreshold) || degradedThreshold < 1
  ) {
    throw new WorkerRuntimeError("INVALID_WORKER_CONFIG");
  }

  if (options.mode === "gated-live" && options.liveActivationApproved !== true) {
    throw new WorkerRuntimeError("LIVE_ACTIVATION_BLOCKED");
  }

  const workerId = options.workerId ?? randomUUID();
  const clock = options.clock ?? systemClock;
  const changes = options.changes ?? new MonitorChanges(clock);
  const revocablePolicy: RevocableDestinationPolicy<T> = createRevocablePolicy(
    options.policy,
    changes,
  );

  let state: WorkerState = "STOPPED";
  let hasStarted = false;
  let leaseLost = false;
  let startedAtMs: number | null = null;
  let lastHeartbeatMs: number | null = null;
  let lastHeartbeatMono: number | null = null;
  let lastErrorCategory: WorkerErrorCategory | null = null;
  let cleanShutdown: boolean | null = null;
  let cancelHeartbeat: (() => void) | undefined;
  let heartbeatRunning = false;

  let savedChecks = 0;
  let staleChecks = 0;
  let deniedOrFailed = 0;
  let scanFailures = 0;
  let consecutiveScanFailures = 0;

  let lease: WorkerLease | undefined;
  let scheduler: MonitoringScheduler<T> | undefined;
  let shutdownFn: (() => Promise<boolean>) | undefined;
  let stopPromise: Promise<boolean> | undefined;

  const health = (): WorkerHealthSnapshot => {
    const age = lastHeartbeatMono === null
      ? null
      : Math.max(0, Math.round(clock.monotonicTime() - lastHeartbeatMono));
    const freshHeartbeat = age !== null && age <= heartbeatStaleMs;
    return {
      workerId,
      mode: options.mode,
      state,
      startedAt: startedAtMs === null ? null : new Date(startedAtMs).toISOString(),
      lastHeartbeatAt: lastHeartbeatMs === null ? null : new Date(lastHeartbeatMs).toISOString(),
      heartbeatAgeMs: age,
      isHealthy: state === "READY" && !leaseLost && !changes.hasQuarantine && freshHeartbeat,
      activeGrantCount: revocablePolicy.activeGrantCount,
      revokedGrantCount: revocablePolicy.revokedGrantCount,
      lastErrorCategory,
      counters: {
        savedChecks,
        staleChecks,
        deniedOrFailed,
        scanFailures,
        consecutiveScanFailures,
      },
      quarantineActive: changes.hasQuarantine,
      cleanShutdown,
    };
  };

  const setState = (next: WorkerState) => {
    if (state === next) return;
    state = next;
    options.onStateChange?.(health());
  };

  const recordDiagnostic = (category: WorkerErrorCategory) => {
    lastErrorCategory = category;
    options.onDiagnostic?.(category);
  };

  const handleLeaseLost = () => {
    if (leaseLost || state === "STOPPING" || state === "STOPPED") return;
    leaseLost = true;
    revocablePolicy.revokeAll();
    recordDiagnostic("LEASE_LOST");
    setState("DEGRADED");
  };

  const report = (category: Diagnostic) => {
    recordDiagnostic(category);
    if (category === "SCAN_FAILED") {
      scanFailures++;
      consecutiveScanFailures++;
      if (state === "READY" && consecutiveScanFailures >= degradedThreshold) {
        setState("DEGRADED");
      }
      return;
    }
    if (
      category === "DESTINATION_DENIED" ||
      category === "CHECK_FAILED" ||
      category === "PERSISTENCE_UNCONFIRMED"
    ) {
      deniedOrFailed++;
      if (category === "PERSISTENCE_UNCONFIRMED" && state === "READY") {
        setState("DEGRADED");
      }
    }
  };

  const evaluateHealthTransition = (leaseOk: boolean) => {
    if (state === "STOPPING" || state === "STOPPED") return;
    if (!leaseOk) {
      handleLeaseLost();
      return;
    }
    if (changes.hasQuarantine || consecutiveScanFailures >= degradedThreshold) {
      if (state === "READY") setState("DEGRADED");
      return;
    }
    if (state === "DEGRADED" && !leaseLost) {
      setState("READY");
    }
  };

  const isStoppingOrStopped = (): boolean => state === "STOPPING" || state === "STOPPED";

  const runHeartbeat = async () => {
    if (heartbeatRunning || isStoppingOrStopped()) return;
    heartbeatRunning = true;
    try {
      const leaseOk = lease ? await lease.verify() : false;
      if (isStoppingOrStopped()) return;
      if (leaseOk) {
        lastHeartbeatMs = clock.wallTime();
        lastHeartbeatMono = clock.monotonicTime();
      } else {
        recordDiagnostic("HEARTBEAT_FAILED");
      }
      evaluateHealthTransition(leaseOk);
      options.onHeartbeat?.(health());
    } finally {
      heartbeatRunning = false;
    }
  };

  const scheduleHeartbeat = () => {
    if (state !== "READY" && state !== "DEGRADED") return;
    cancelHeartbeat = clock.schedule(() => {
      void runHeartbeat().finally(() => {
        scheduleHeartbeat();
      });
    }, heartbeatIntervalMs);
  };

  const stop = (): Promise<boolean> => {
    if (stopPromise) return stopPromise;
    cancelHeartbeat?.();
    cancelHeartbeat = undefined;
    if (state === "STOPPED" && !lease && !scheduler) {
      stopPromise = Promise.resolve(cleanShutdown ?? true);
      return stopPromise;
    }
    setState("STOPPING");
    const runner = shutdownFn ?? createShutdown({
      stopMutations: () => changes.stopMutations(),
      stopWorker: () => scheduler?.stop() ?? Promise.resolve(),
      closeHttp: () => changes.drainMutations(),
      confirmTransactions: async () => {
        await changes.reconcile(true);
        return !changes.hasQuarantine;
      },
      forceHttp: () => undefined,
      disconnect: async () => {
        try {
          await options.disconnect?.();
        } finally {
          await lease?.release();
          lease = undefined;
        }
      },
      report,
    }, clock);
    shutdownFn = runner;
    stopPromise = runner().then((clean) => {
      cleanShutdown = clean;
      setState("STOPPED");
      return clean;
    });
    return stopPromise;
  };

  const start = async (): Promise<void> => {
    if (hasStarted) {
      if (state === "STOPPED" || state === "STOPPING") {
        throw new WorkerRuntimeError("WORKER_ALREADY_STOPPED");
      }
      return;
    }
    hasStarted = true;
    setState("STARTING");

    try {
      lease = await options.acquireLease(handleLeaseLost);
      if (options.validateTargets) {
        const valid = await options.validateTargets();
        if (!valid) throw new WorkerRuntimeError("TARGET_VALIDATION_FAILED");
      }

      const wrappedRepo: CheckRepository = {
        ...options.repository,
        async candidates(ids) {
          const rows = await options.repository.candidates(ids);
          // A successful candidate scan resets consecutive scan failures and can lift DEGRADED.
          if (consecutiveScanFailures > 0) {
            consecutiveScanFailures = 0;
            if (!leaseLost && !changes.hasQuarantine && state === "DEGRADED") {
              setState("READY");
            }
          }
          return rows;
        },
        async save(candidate, attemptId, outcome, signal) {
          const result = await options.repository.save(candidate, attemptId, outcome, signal);
          if (result === "saved") {
            savedChecks++;
            consecutiveScanFailures = 0;
          } else {
            staleChecks++;
          }
          return result;
        },
      };

      scheduler = new MonitoringScheduler({
        repository: wrappedRepo,
        policy: revocablePolicy,
        transport: options.transport,
        maximumTimeout: maximumTimeoutMs,
        minimumIntervalSeconds,
        minimumBackoffMs,
        clock,
        changes,
        report,
      });

      shutdownFn = createShutdown({
        stopMutations: () => changes.stopMutations(),
        stopWorker: () => scheduler?.stop() ?? Promise.resolve(),
        closeHttp: () => changes.drainMutations(),
        confirmTransactions: async () => {
          await changes.reconcile(true);
          return !changes.hasQuarantine;
        },
        forceHttp: () => undefined,
        disconnect: async () => {
          try {
            await options.disconnect?.();
          } finally {
            await lease?.release();
            lease = undefined;
          }
        },
        report,
      }, clock);

      startedAtMs = clock.wallTime();
      lastHeartbeatMs = startedAtMs;
      lastHeartbeatMono = clock.monotonicTime();
      changes.startMutationRecovery();
      scheduler.start();
      setState("READY");
      scheduleHeartbeat();
    } catch (error) {
      recordDiagnostic("STARTUP_FAILED");
      await stop();
      throw error;
    }
  };

  return {
    workerId,
    start,
    stop,
    health,
    revokeMonitor: (monitorId) => revocablePolicy.revokeMonitor(monitorId),
    revokeAll: () => revocablePolicy.revokeAll(),
  };
}
