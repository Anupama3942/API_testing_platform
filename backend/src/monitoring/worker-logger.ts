import type {
  WorkerCounters,
  WorkerErrorCategory,
  WorkerHealthSnapshot,
  WorkerMode,
  WorkerState,
} from "./worker-runtime";

export type WorkerLogEvent =
  | "worker.starting"
  | "worker.state_changed"
  | "worker.heartbeat"
  | "worker.diagnostic"
  | "worker.grants_refreshed"
  | "worker.health_server_started"
  | "worker.shutdown_requested"
  | "worker.stopped"
  | "worker.error";

export interface SanitizedWorkerLog {
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly event: WorkerLogEvent;
  readonly workerId: string;
  readonly mode: WorkerMode;
  readonly state?: WorkerState;
  readonly isHealthy?: boolean;
  readonly activeGrantCount?: number;
  readonly revokedGrantCount?: number;
  readonly rejectedGrantCount?: number;
  readonly lastErrorCategory?: WorkerErrorCategory | null;
  readonly counters?: WorkerCounters;
  readonly quarantineActive?: boolean;
  readonly cleanShutdown?: boolean | null;
  readonly category?: string;
}

export interface WorkerLogger {
  info(event: WorkerLogEvent, fields?: Partial<Omit<SanitizedWorkerLog, "timestamp" | "level" | "event" | "workerId" | "mode">>): void;
  warn(event: WorkerLogEvent, fields?: Partial<Omit<SanitizedWorkerLog, "timestamp" | "level" | "event" | "workerId" | "mode">>): void;
  error(event: WorkerLogEvent, fields?: Partial<Omit<SanitizedWorkerLog, "timestamp" | "level" | "event" | "workerId" | "mode">>): void;
  snapshot(event: WorkerLogEvent, health: WorkerHealthSnapshot): void;
}

const SAFE_CATEGORY = /^[A-Z0-9_]{1,64}$/;

/**
 * Allowlisted structured JSON logger for the monitoring worker.
 * Strictly strips arbitrary properties so URLs, IPs, tokens, credentials, and
 * request bodies can never enter log output.
 */
export function createWorkerLogger(
  workerId: string,
  mode: WorkerMode,
  sink: (line: string) => void = (line) => console.log(line),
): WorkerLogger {
  const emit = (
    level: "info" | "warn" | "error",
    event: WorkerLogEvent,
    fields: Partial<Omit<SanitizedWorkerLog, "timestamp" | "level" | "event" | "workerId" | "mode">> = {},
  ) => {
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      event,
      workerId,
      mode,
    };
    if (fields.state !== undefined) entry.state = fields.state;
    if (fields.isHealthy !== undefined) entry.isHealthy = Boolean(fields.isHealthy);
    if (typeof fields.activeGrantCount === "number") entry.activeGrantCount = fields.activeGrantCount;
    if (typeof fields.revokedGrantCount === "number") entry.revokedGrantCount = fields.revokedGrantCount;
    if (typeof fields.rejectedGrantCount === "number") entry.rejectedGrantCount = fields.rejectedGrantCount;
    if (fields.lastErrorCategory !== undefined) entry.lastErrorCategory = fields.lastErrorCategory;
    if (fields.counters) {
      entry.counters = {
        savedChecks: fields.counters.savedChecks,
        staleChecks: fields.counters.staleChecks,
        deniedOrFailed: fields.counters.deniedOrFailed,
        scanFailures: fields.counters.scanFailures,
        consecutiveScanFailures: fields.counters.consecutiveScanFailures,
      };
    }
    if (fields.quarantineActive !== undefined) entry.quarantineActive = Boolean(fields.quarantineActive);
    if (fields.cleanShutdown !== undefined) entry.cleanShutdown = fields.cleanShutdown;
    if (typeof fields.category === "string" && SAFE_CATEGORY.test(fields.category)) {
      entry.category = fields.category;
    }
    sink(JSON.stringify(entry));
  };

  return {
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
    snapshot(event, health) {
      emit(health.state === "DEGRADED" ? "warn" : "info", event, {
        state: health.state,
        isHealthy: health.isHealthy,
        activeGrantCount: health.activeGrantCount,
        revokedGrantCount: health.revokedGrantCount,
        lastErrorCategory: health.lastErrorCategory,
        counters: health.counters,
        quarantineActive: health.quarantineActive,
        cleanShutdown: health.cleanShutdown,
      });
    },
  };
}
