import { CheckSource, Prisma } from "@prisma/client";
import type { ConfirmationDatabase } from "./confirmation-database";
import { MAX_GRANTS } from "./contracts";
import type { Candidate, CheckOutcome, Clock } from "./contracts";
import { createDispatchAuthorization } from "./dispatch-authorization";
import type { DispatchAuthorization } from "./dispatch-authorization";
import { boundedTransaction, confirmMonitorTermination, monitorTransaction } from "./monitor-transaction";
import type { TransactionDatabase } from "./monitor-transaction";
import { evaluateIncidentForCheck } from "../services/incident.service";

export type Persistence = "saved" | "stale";

export interface CheckRepository {
  dispatchAuthorization?: DispatchAuthorization;
  candidates(ids: readonly string[]): Promise<Candidate[]>;
  isCurrent(candidate: Candidate): Promise<boolean>;
  save(candidate: Candidate, attemptId: string, outcome: CheckOutcome, signal: AbortSignal): Promise<Persistence>;
  reconcile(candidate: Candidate, attemptId: string, identity?: string): Promise<"saved" | "absent" | undefined>;
}

function snapshot(candidate: Candidate) {
  const { id, userId, updatedAt, url, method, interval, timeout, expectedStatus } = candidate;
  return { id, userId, updatedAt, url, method, interval, timeout, expectedStatus, isActive: true };
}

export function createCheckRepository(
  prisma: TransactionDatabase, confirmation: ConfirmationDatabase,
  source: "SIMULATED" | "LIVE" = CheckSource.SIMULATED, clock?: Clock,
): CheckRepository {
  const completed: Prisma.MonitorCheckWhereInput = { source };
  function stillCurrent(candidate: Candidate): Prisma.MonitorWhereInput {
    const newer = candidate.latestCheck ? { checkedAt: { gt: candidate.latestCheck } } : {};
    // Exclude a more recent completed result even if the monitor update shared a timestamp.
    return { ...snapshot(candidate), checks: { none: { AND: [completed, newer] } } };
  }

  return {
    dispatchAuthorization: source === CheckSource.LIVE ? createDispatchAuthorization(prisma, stillCurrent, clock) : undefined,

    async candidates(ids) {
      if (!ids.length) return [];
      const rows = await boundedTransaction(prisma, (tx) => tx.monitor.findMany({
        where: { id: { in: ids.slice(0, MAX_GRANTS) }, isActive: true },
        orderBy: { id: "asc" },
        take: MAX_GRANTS,
        select: {
          id: true, userId: true, url: true, method: true, interval: true, timeout: true,
          expectedStatus: true, updatedAt: true,
          checks: { where: completed, take: 1, orderBy: { checkedAt: "desc" }, select: { checkedAt: true } },
        },
      }));
      return rows.map(({ checks, ...row }) => ({ ...row, latestCheck: checks[0]?.checkedAt ?? null }));
    },

    async isCurrent(candidate) {
      return !!(await boundedTransaction(prisma, (tx) =>
        tx.monitor.findFirst({ where: stillCurrent(candidate), select: { id: true } })));
    },

    async save(candidate, attemptId, outcome, signal) {
      if (signal.aborted) return "stale";
      return monitorTransaction(prisma, candidate.id, true, async (tx, willWrite) => {
        willWrite();
        const updated = await tx.monitor.updateMany({
          where: stillCurrent(candidate),
          data: { status: outcome.status, statusSource: source },
        });
        signal.throwIfAborted();
        if (updated.count !== 1) return "stale";
        const createdCheck = await tx.monitorCheck.create({
          data: { id: attemptId, monitorId: candidate.id, ...outcome, source },
          select: { id: true, status: true, source: true, errorMessage: true, checkedAt: true },
        });
        const monitorMeta = await tx.monitor.findUnique({
          where: { id: candidate.id },
          select: { configResetAt: true },
        });
        await evaluateIncidentForCheck(tx, {
          userId: candidate.userId,
          monitorId: candidate.id,
          configResetAt: monitorMeta?.configResetAt ?? null,
          currentCheck: createdCheck,
        });
        signal.throwIfAborted();
        return "saved";
      }, { signal, ownerId: candidate.userId });
    },

    async reconcile(candidate, attemptId, identity) {
      return confirmMonitorTermination(confirmation, identity, candidate.id, async (query) => {
        const [result] = await query<{ matches: boolean }>(Prisma.sql`
          SELECT checks."monitorId" = ${candidate.id}::uuid
            AND checks.source::text = ${source}
            AND monitors."userId" = ${candidate.userId}::uuid AS matches
          FROM monitor_checks checks JOIN monitors ON monitors.id = checks."monitorId"
          WHERE checks.id = ${attemptId}::uuid`);
        if (!result) return "absent";
        return result.matches ? "saved" : undefined;
      }, { ownerId: candidate.userId });
    },
  };
}
