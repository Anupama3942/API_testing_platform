import { randomUUID } from "node:crypto";
import type { CheckRepository } from "./check-repository";
import { runCheck } from "./check-runner";
import type { Candidate, Clock, ControlledTransport, Report } from "./contracts";
import type { Approval, DestinationPolicy } from "./destination-policy";
import { MonitorWriteError } from "./monitor-changes";
import type { MonitorChanges } from "./monitor-changes";

const TICK_MS = 5000;
const GLOBAL_LIMIT = 4;
const ACCOUNT_LIMIT = 2;
const MAX_BACKOFF_TICKS = 4;

function settings(candidate: Candidate): string {
  return JSON.stringify([candidate.userId, candidate.url, candidate.method, candidate.interval,
    candidate.timeout, candidate.expectedStatus]);
}

interface Job {
  userId: string;
  destination: string;
  controller: AbortController;
  done: Promise<void>;
}

interface Options {
  repository: CheckRepository;
  policy: DestinationPolicy;
  transport: ControlledTransport;
  clock: Clock;
  changes: MonitorChanges;
  report: Report;
}

export class MonitoringScheduler {
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, { until: number; ticks: number; settings: string }>();
  private readonly generations = new Map<string, number>();
  private unsubscribe?: () => void;
  private running = false;
  private cancelTick?: () => void;
  private poll?: Promise<void>;
  private stopped?: Promise<void>;
  private cursor = "";

  constructor(private readonly options: Options) {}

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.options.changes.enabled = true;
    this.unsubscribe = this.options.changes.onInvalidate((id) => {
      if (!this.options.policy.monitorIds.includes(id)) return;
      this.failures.delete(id);
      this.generations.set(id, this.generation(id) + 1);
    });
    this.schedule();
  }

  stop(): Promise<void> {
    if (this.stopped) return this.stopped;
    this.running = false;
    this.cancelTick?.();
    this.unsubscribe?.();
    for (const job of this.jobs.values()) job.controller.abort();
    this.stopped = Promise.allSettled([this.poll, ...Array.from(this.jobs.values(), (job) => job.done)])
      .then(async () => {
        await this.options.changes.reconcileWorkerChecks();
        this.failures.clear();
        this.generations.clear();
      });
    return this.stopped;
  }

  private schedule(): void {
    if (!this.running) return;
    this.cancelTick = this.options.clock.schedule(() => {
      this.poll = this.scan().finally(() => {
        this.poll = undefined;
        this.schedule();
      });
    }, TICK_MS);
  }

  private async scan(): Promise<void> {
    const { clock, policy, repository, report, changes } = this.options;
    if (!this.running || this.jobs.size >= GLOBAL_LIMIT) return;
    try {
      await changes.reconcileWorkerChecks();
      if (!this.running || changes.saturated) return;
      const rows = await repository.candidates(policy.monitorIds);
      if (!this.running) return;
      const ids = new Set(rows.map(({ id }) => id));
      for (const id of this.failures.keys()) {
        if (!ids.has(id)) this.failures.delete(id);
      }
      const split = rows.findIndex(({ id }) => id > this.cursor);
      const ordered = split > 0 ? [...rows.slice(split), ...rows.slice(0, split)] : rows;
      const now = clock.wallTime();
      const monotonic = clock.monotonicTime();
      for (const candidate of ordered) {
        if (this.jobs.size >= GLOBAL_LIMIT) break;
        const nextDue = candidate.latestCheck
          ? candidate.latestCheck.getTime() + candidate.interval * 1000
          : now;
        const backoff = this.failures.get(candidate.id);
        if (backoff && backoff.settings !== settings(candidate)) this.failures.delete(candidate.id);
        if (nextDue > now || this.jobs.has(candidate.id) || changes.isQuarantined(candidate.id) ||
            (this.failures.get(candidate.id)?.until ?? 0) > monotonic) continue;

        const approval = policy.approve(candidate);
        if (!approval) {
          this.backoff(candidate);
          report("DESTINATION_DENIED");
          continue;
        }
        const jobs = [...this.jobs.values()];
        if (jobs.some(({ destination }) => destination === approval.destination) ||
            jobs.filter(({ userId }) => userId === candidate.userId).length >= ACCOUNT_LIMIT) continue;

        this.cursor = candidate.id;
        this.admit(candidate, approval);
      }
    } catch {
      report("SCAN_FAILED");
    }
  }

  private backoff(candidate: Candidate): void {
    if (!this.running) return;
    const ticks = Math.min(MAX_BACKOFF_TICKS, (this.failures.get(candidate.id)?.ticks ?? 0) + 1);
    this.failures.set(candidate.id, {
      ticks, settings: settings(candidate), until: this.options.clock.monotonicTime() + ticks * TICK_MS,
    });
  }

  private generation(id: string): number {
    return this.generations.get(id) ?? 0;
  }

  private admit(candidate: Candidate, approval: Approval): void {
    const { changes, report } = this.options;
    const controller = new AbortController();
    const generation = this.generation(candidate.id);
    const untrack = changes.track(candidate.id, controller);
    const done = Promise.resolve()
      .then(() => this.execute(candidate, approval, controller.signal, generation))
      .catch((error: unknown) => {
        if (error instanceof MonitorWriteError && error.code === "MONITOR_WRITE_UNCONFIRMED") {
          report("PERSISTENCE_UNCONFIRMED");
        } else if (!controller.signal.aborted && generation === this.generation(candidate.id)) {
          this.backoff(candidate);
          report("CHECK_FAILED");
        }
      })
      .finally(() => {
        untrack();
        this.jobs.delete(candidate.id);
      });
    this.jobs.set(candidate.id, { userId: candidate.userId, destination: approval.destination, controller, done });
  }

  private async execute(candidate: Candidate, approval: Approval, signal: AbortSignal, generation: number): Promise<void> {
    const { changes, clock, repository, report, transport } = this.options;
    if (signal.aborted) return;
    const current = await repository.isCurrent(candidate);
    if (!current || signal.aborted) return;

    const attemptId = randomUUID();
    const outcome = await runCheck(transport, clock, { ...candidate, fixture: approval.fixture }, signal);
    if (!outcome || signal.aborted) return;

    const saved = await changes.exclusive(candidate.id, async () => {
      try {
        return await repository.save(candidate, attemptId, outcome, signal);
      } catch (error) {
        if (!(error instanceof MonitorWriteError) || error.code !== "MONITOR_WRITE_UNCONFIRMED") throw error;
        throw new MonitorWriteError(error.code, async () => {
          const reconciled = await repository.reconcile(candidate, attemptId, error.confirmationIdentity);
          if (reconciled === "absent" && !signal.aborted && generation === this.generation(candidate.id)) {
            this.backoff(candidate);
          }
          return reconciled !== undefined;
        });
      }
    }, signal, { ownerId: candidate.userId });
    if (saved === "saved") this.failures.delete(candidate.id);
    else if (!signal.aborted) report("STALE_RESULT");
  }
}
