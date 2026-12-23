import { systemClock } from "./contracts";
import type { Clock } from "./contracts";

export class MonitorWriteError extends Error {
  constructor(
    readonly code: "MONITOR_BUSY" | "MONITOR_WRITE_UNCONFIRMED",
    readonly confirmTermination?: () => Promise<boolean>,
  ) {
    super(code);
  }
}

const busy = () => new MonitorWriteError("MONITOR_BUSY");

interface Waiter {
  id: string;
  grant(): void;
  reject(): void;
}

interface Protection {
  confirm?: () => Promise<boolean>;
  checking?: Promise<void>;
  attempts: number;
}

const limits = { active: 4, preflight: 4, perMonitor: 2, waiting: 16, waitMs: 250, reconciliationAttempts: 3 };

/** Bounds short database writes and retains protection across uncertain outcomes. */
export class MonitorChanges {
  private readonly active = new Map<string, Protection>();
  private readonly waiting = new Set<Waiter>();
  private readonly checks = new Map<string, Set<AbortController>>();
  private readonly invalidations = new Set<(id: string) => void>();
  private preflights = 0;
  enabled = false;

  constructor(private readonly clock: Clock = systemClock) {}

  get saturated(): boolean {
    return this.active.size >= limits.active;
  }

  isQuarantined(id: string): boolean {
    return this.active.get(id)?.confirm !== undefined;
  }

  async preflight<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted || this.preflights >= limits.preflight) throw busy();
    this.preflights++;
    try {
      const result = await read();
      if (signal?.aborted) throw busy();
      return result;
    } finally {
      this.preflights--;
    }
  }

  async exclusive<T>(id: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(id, signal);
    const protection = this.active.get(id)!;
    try {
      if (signal?.aborted) throw busy();
      return await operation();
    } catch (error) {
      if (error instanceof MonitorWriteError && error.confirmTermination) {
        protection.confirm = error.confirmTermination;
      }
      throw error;
    } finally {
      if (!protection.confirm) this.release(id);
    }
  }

  async reconcile(): Promise<void> {
    await Promise.all([...this.active].map(([id, entry]) => {
      if (entry.checking) return entry.checking;
      if (!entry.confirm || entry.attempts >= limits.reconciliationAttempts) return;
      const confirm = entry.confirm;
      entry.attempts++;
      return entry.checking = Promise.resolve().then(async () => {
        try {
          if (await confirm()) this.release(id);
        } catch {
          // An unavailable database cannot prove termination.
        } finally {
          entry.checking = undefined;
        }
      });
    }));
  }

  private acquire(id: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.active.get(id)?.confirm) return Promise.reject(busy());
    if (!this.saturated && !this.active.has(id)) {
      this.active.set(id, { attempts: 0 });
      return Promise.resolve();
    }
    if (this.waiting.size >= limits.waiting ||
        [...this.waiting].filter((entry) => entry.id === id).length >= limits.perMonitor) {
      return Promise.reject(busy());
    }
    return new Promise<void>((resolve, reject) => {
      const deadline = this.clock.monotonicTime() + limits.waitMs;
      const detach = () => {
        cancelTimer();
        signal?.removeEventListener("abort", waiter.reject);
        this.waiting.delete(waiter);
      };
      const waiter = {
        id,
        grant: () => {
          if (signal?.aborted || this.clock.monotonicTime() >= deadline) {
            waiter.reject();
            return;
          }
          detach();
          this.active.set(id, { attempts: 0 });
          resolve();
        },
        reject: () => { detach(); reject(busy()); },
      };
      const cancelTimer = this.clock.schedule(waiter.reject, limits.waitMs);
      this.waiting.add(waiter);
      signal?.addEventListener("abort", waiter.reject, { once: true });
    });
  }

  private release(id: string): void {
    this.active.delete(id);
    for (const waiter of this.waiting) {
      if (this.saturated) break;
      if (!this.active.has(waiter.id)) waiter.grant();
    }
  }

  track(id: string, controller: AbortController): () => void {
    const active = this.checks.get(id) ?? new Set<AbortController>();
    active.add(controller);
    this.checks.set(id, active);
    return () => {
      active.delete(controller);
      if (active.size === 0) this.checks.delete(id);
    };
  }

  onInvalidate(notify: (id: string) => void): () => void {
    this.invalidations.add(notify);
    return () => { this.invalidations.delete(notify); };
  }

  invalidate(id: string): void {
    for (const controller of this.checks.get(id) ?? []) controller.abort();
    for (const notify of this.invalidations) notify(id);
  }
}

export const monitorChanges = new MonitorChanges();
