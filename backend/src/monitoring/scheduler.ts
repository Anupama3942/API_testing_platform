import { randomUUID } from "node:crypto";
import type { CheckRepository } from "./check-repository";
import { runCheck } from "./check-runner";
import type { Candidate, Clock, ControlledTransport, Report } from "./contracts";
import type { Approval, DestinationPolicy } from "./destination-policy";
import type { MonitorChanges } from "./monitor-changes";

const TICK_MS = 5000;
const GLOBAL_LIMIT = 4;
const ACCOUNT_LIMIT = 2;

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
  private readonly nextAllowed = new Map<string, number>();
  private running = false;
  private cancelTick?: () => void;
  private poll?: Promise<void>;
  private stopped?: Promise<void>;
  private cursor = "";

  constructor(private readonly options: Options) {}

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.schedule();
  }

  stop(): Promise<void> {
    if (this.stopped) return this.stopped;
    this.running = false;
    this.cancelTick?.();
    for (const job of this.jobs.values()) job.controller.abort();
    this.stopped = Promise.allSettled([this.poll, ...Array.from(this.jobs.values(), (job) => job.done)])
      .then(() => undefined);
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
    const { clock, policy, repository, report } = this.options;
    if (!this.running || this.jobs.size >= GLOBAL_LIMIT) return;
    try {
      const rows = await repository.candidates(policy.monitorIds);
      if (!this.running) return;
      const split = rows.findIndex(({ id }) => id > this.cursor);
      const ordered = split > 0 ? [...rows.slice(split), ...rows.slice(0, split)] : rows;
      const now = clock.wallTime();
      const monotonic = clock.monotonicTime();
      for (const candidate of ordered) {
        if (this.jobs.size >= GLOBAL_LIMIT) break;
        const nextDue = candidate.latestCheck
          ? candidate.latestCheck.getTime() + candidate.interval * 1000
          : now;
        if (nextDue > now || this.jobs.has(candidate.id) || (this.nextAllowed.get(candidate.id) ?? 0) > monotonic) continue;

        const approval = policy.approve(candidate);
        if (!approval) {
          this.defer(candidate);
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

  private defer(candidate: Candidate): void {
    this.nextAllowed.set(candidate.id, this.options.clock.monotonicTime() + candidate.interval * 1000);
  }

  private admit(candidate: Candidate, approval: Approval): void {
    const { changes, report } = this.options;
    const controller = new AbortController();
    const untrack = changes.track(candidate.id, controller);
    const done = Promise.resolve()
      .then(() => this.execute(candidate, approval, controller.signal))
      .catch(() => { if (!controller.signal.aborted) report("CHECK_FAILED"); })
      .finally(() => {
        this.defer(candidate);
        untrack();
        this.jobs.delete(candidate.id);
      });
    this.jobs.set(candidate.id, { userId: candidate.userId, destination: approval.destination, controller, done });
  }

  private async execute(candidate: Candidate, approval: Approval, signal: AbortSignal): Promise<void> {
    const { changes, clock, repository, report, transport } = this.options;
    if (signal.aborted) return;
    const current = await changes.exclusive(candidate.id, () => repository.isCurrent(candidate));
    if (!current || signal.aborted) return;

    const attemptId = randomUUID();
    const outcome = await runCheck(transport, clock, { ...candidate, fixture: approval.fixture }, signal);
    if (!outcome || signal.aborted) return;

    const saved = await changes.exclusive(candidate.id, () =>
      repository.save(candidate, attemptId, outcome, signal));
    if (signal.aborted) return;
    if (saved === "stale") report("STALE_RESULT");
    if (saved === "unconfirmed") report("PERSISTENCE_UNCONFIRMED");
  }
}
