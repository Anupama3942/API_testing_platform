import { systemClock } from "./contracts";
import type { Clock } from "./contracts";

export class MonitorWriteError extends Error {
  constructor(
    readonly code: "MONITOR_BUSY" | "MONITOR_WRITE_UNCONFIRMED",
    readonly confirmTermination?: () => Promise<boolean>,
    readonly confirmationIdentity?: string,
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

interface Confirmation {
  confirm?: () => Promise<boolean>;
  checking?: Promise<void>;
}

interface Protection extends Confirmation {
  attempts: number;
  ownerId?: string;
}

export interface MonitorMutationScope {
  id: string;
  ownerId: string;
  create?: boolean;
}

type Mutation = MonitorMutationScope & Confirmation & {
  done?: Promise<unknown>;
  nextCheck: number;
  failures: number;
};

const limits = { active: 4, preflight: 4, perMonitor: 2, waiting: 16, waitMs: 250,
  reconciliationAttempts: 3, mutations: 20, reconciliationIntervalMs: 250, reconciliationMaxBackoffMs: 30_000 };

/** Bounds short database writes and retains protection across uncertain outcomes. */
export class MonitorChanges {
  private readonly active = new Map<string, Protection>();
  private readonly waiting = new Set<Waiter>();
  private readonly checks = new Map<string, Set<AbortController>>();
  private readonly invalidations = new Set<(id: string) => void>();
  private readonly mutations = new Set<Mutation>();
  private acceptingMutations = true;
  private recoveringMutations = false;
  private recoveryTimer?: { dueAt: number; cancel: () => void };
  private recoveryInProgress = false;
  private nextRecoveryAt = 0;
  private lastRecoveryOwner = "";
  private preflights = 0;
  enabled = false;

  constructor(private readonly clock: Clock = systemClock) {}

  get saturated(): boolean {
    return this.active.size >= limits.active;
  }

  isQuarantined(id: string): boolean {
    return this.active.get(id)?.confirm !== undefined ||
      [...this.mutations].some((entry) => entry.id === id && entry.confirm);
  }

  get hasQuarantine(): boolean {
    return [...this.active.values(), ...this.mutations].some((entry) => entry.confirm);
  }

  startMutationRecovery(): void {
    if (!this.acceptingMutations) return;
    this.recoveringMutations = true;
    this.scheduleMutationRecovery();
  }

  stopMutations(): void {
    this.acceptingMutations = false;
    this.recoveringMutations = false;
    this.cancelMutationRecovery();
  }

  async drainMutations(): Promise<void> {
    await Promise.allSettled([...this.mutations].flatMap((entry) => [entry.done, entry.checking]));
  }

  mutate<T>(
    scope: MonitorMutationScope, authorize: (() => Promise<unknown>) | undefined,
    operation: () => Promise<T>, signal?: AbortSignal,
  ): Promise<T> {
    if (!this.acceptingMutations || signal?.aborted || this.mutations.size >= limits.mutations) {
      return Promise.reject(busy());
    }
    const entry: Mutation = { ...scope, nextCheck: 0, failures: 0 };
    this.mutations.add(entry);
    const execute = async () => {
      this.assertWritable(scope);
      try {
        return await operation();
      } catch (error) {
        if (error instanceof MonitorWriteError && error.confirmTermination) {
          entry.confirm = error.confirmTermination;
          this.invalidate(scope.id);
          this.scheduleMutationRecovery();
        }
        throw error;
      }
    };
    const pending = Promise.resolve().then(async () => {
      // A quarantined delete can hide its own row. Otherwise verify ownership
      // before exposing owner-wide contention to a caller targeting a record.
      this.assertWritable(scope, authorize !== undefined);
      if (authorize) await this.preflight(authorize, signal);
      this.assertWritable(scope);
      return this.enabled && !scope.create
        ? this.exclusive(scope.id, execute, signal, { quarantine: false })
        : execute();
    });
    const done = pending.finally(() => {
      entry.done = undefined;
      if (!entry.confirm) this.mutations.delete(entry);
    });
    entry.done = done;
    return done;
  }

  assertWritable(scope: MonitorMutationScope, exactIdOnly = false): void {
    const worker = this.active.get(scope.id);
    if ((worker?.confirm && worker.ownerId === scope.ownerId) || [...this.mutations].some((entry) =>
      entry.confirm && entry.ownerId === scope.ownerId &&
      (entry.id === scope.id || (!exactIdOnly && (scope.create || entry.create))))) {
      throw busy();
    }
  }

  async settleRead(ownerId: string, id?: string): Promise<void> {
    const matches = (entry: Mutation) => entry.confirm && entry.ownerId === ownerId && (!id || entry.id === id);
    if (this.acceptingMutations) {
      await Promise.all([...this.mutations].filter(matches).map((entry) => this.reconcileMutation(entry, false)));
    }
    this.assertReadable(ownerId, id);
  }

  assertReadable(ownerId: string, id?: string): void {
    if ([...this.mutations].some((entry) => entry.confirm && entry.ownerId === ownerId && (!id || entry.id === id)) ||
        [...this.active].some(([key, entry]) => entry.confirm && entry.ownerId === ownerId && (!id || key === id))) {
      throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED");
    }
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

  async exclusive<T>(id: string, operation: () => Promise<T>, signal?: AbortSignal,
    options: { ownerId?: string; quarantine?: boolean } = {}): Promise<T> {
    await this.acquire(id, signal);
    const protection = this.active.get(id)!;
    protection.ownerId = options.ownerId;
    try {
      if (signal?.aborted) throw busy();
      return await operation();
    } catch (error) {
      if (options.quarantine !== false && error instanceof MonitorWriteError && error.confirmTermination) {
        protection.confirm = error.confirmTermination;
      }
      throw error;
    } finally {
      if (!protection.confirm) this.release(id);
    }
  }

  async reconcileWorkerChecks(): Promise<void> {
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

  async reconcile(forceMutations = false): Promise<void> {
    await Promise.all([this.reconcileWorkerChecks(),
      ...[...this.mutations].map((entry) => this.reconcileMutation(entry, forceMutations))]);
  }

  private reconcileMutation(entry: Mutation, force: boolean): Promise<void> | undefined {
    if (entry.checking) return entry.checking;
    if (!entry.confirm || (!force && this.clock.monotonicTime() < entry.nextCheck)) return;
    const confirm = entry.confirm;
    entry.checking = Promise.resolve().then(async () => {
      try {
        if (await confirm()) {
          this.mutations.delete(entry);
          this.grantWaiters();
          return;
        }
      } catch {
        // Keep protection when the fence or the authoritative read cannot be confirmed.
      } finally {
        entry.checking = undefined;
        if (this.mutations.has(entry)) {
          entry.failures = Math.min(entry.failures + 1, 8);
          const backoff = Math.min(limits.reconciliationIntervalMs * 2 ** entry.failures, limits.reconciliationMaxBackoffMs);
          entry.nextCheck = this.clock.monotonicTime() + backoff;
        }
        this.scheduleMutationRecovery();
      }
    });
    this.scheduleMutationRecovery();
    return entry.checking;
  }

  private cancelMutationRecovery(): void {
    this.recoveryTimer?.cancel();
    this.recoveryTimer = undefined;
  }

  private scheduleMutationRecovery(): void {
    if (!this.recoveringMutations || this.recoveryInProgress) return;
    const candidates = [...this.mutations].filter((entry) => entry.confirm && !entry.checking);
    if (!candidates.length) {
      this.cancelMutationRecovery();
      return;
    }
    const dueAt = Math.max(this.nextRecoveryAt, Math.min(...candidates.map(({ nextCheck }) => nextCheck)));
    if (this.recoveryTimer?.dueAt === dueAt) return;
    this.cancelMutationRecovery();
    this.recoveryTimer = {
      dueAt,
      cancel: this.clock.schedule(() => {
        this.recoveryTimer = undefined;
        this.recoverNextMutation();
      }, Math.max(0, Math.ceil(dueAt - this.clock.monotonicTime()))),
    };
  }

  private recoverNextMutation(): void {
    if (!this.recoveringMutations) return;
    const now = this.clock.monotonicTime();
    if (now < this.nextRecoveryAt) {
      this.scheduleMutationRecovery();
      return;
    }
    const eligible = [...this.mutations].filter((entry) => entry.confirm && !entry.checking && entry.nextCheck <= now)
      .sort((left, right) => left.ownerId.localeCompare(right.ownerId) || left.nextCheck - right.nextCheck);
    // Rotate between owners even when one owner holds several of the global slots.
    const entry = eligible.find(({ ownerId }) => ownerId.localeCompare(this.lastRecoveryOwner) > 0) ?? eligible[0];
    if (!entry) {
      this.scheduleMutationRecovery();
      return;
    }
    this.recoveryInProgress = true;
    this.lastRecoveryOwner = entry.ownerId;
    this.nextRecoveryAt = now + limits.reconciliationIntervalMs;
    const checking = this.reconcileMutation(entry, false);
    void Promise.resolve(checking).finally(() => {
      this.recoveryInProgress = false;
      this.scheduleMutationRecovery();
    });
  }

  private acquire(id: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.isQuarantined(id)) return Promise.reject(busy());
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
    this.grantWaiters();
  }

  private grantWaiters(): void {
    for (const waiter of this.waiting) {
      if (this.saturated) break;
      if (!this.active.has(waiter.id) && !this.isQuarantined(waiter.id)) waiter.grant();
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
