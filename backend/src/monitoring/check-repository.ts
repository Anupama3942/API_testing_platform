import type { PrismaClient } from "@prisma/client";
import { MAX_GRANTS } from "./contracts";
import type { Candidate, CheckOutcome } from "./contracts";

export type Persistence = "saved" | "stale" | "unconfirmed";

export interface CheckRepository {
  candidates(ids: readonly string[]): Promise<Candidate[]>;
  isCurrent(candidate: Candidate): Promise<boolean>;
  save(candidate: Candidate, attemptId: string, outcome: CheckOutcome, signal: AbortSignal): Promise<Persistence>;
}

function snapshot(candidate: Candidate) {
  const { id, userId, updatedAt, url, method, interval, timeout, expectedStatus } = candidate;
  return { id, userId, updatedAt, url, method, interval, timeout, expectedStatus, isActive: true };
}

export function createCheckRepository(prisma: Pick<PrismaClient, "monitor" | "monitorCheck" | "$transaction">): CheckRepository {
  return {
    async candidates(ids) {
      if (!ids.length) return [];
      const rows = await prisma.monitor.findMany({
        where: { id: { in: ids.slice(0, MAX_GRANTS) }, isActive: true },
        orderBy: { id: "asc" },
        take: MAX_GRANTS,
        select: {
          id: true, userId: true, url: true, method: true, interval: true, timeout: true,
          expectedStatus: true, updatedAt: true,
          checks: { take: 1, orderBy: { checkedAt: "desc" }, select: { checkedAt: true } },
        },
      });
      return rows.map(({ checks, ...row }) => ({ ...row, latestCheck: checks[0]?.checkedAt ?? null }));
    },

    async isCurrent(candidate) {
      return !!(await prisma.monitor.findFirst({ where: snapshot(candidate), select: { id: true } }));
    },

    async save(candidate, attemptId, outcome, signal) {
      if (signal.aborted) return "stale";
      try {
        return await prisma.$transaction(async (tx) => {
          signal.throwIfAborted();
          const updated = await tx.monitor.updateMany({
            where: snapshot(candidate),
            data: { status: outcome.status },
          });
          signal.throwIfAborted();
          if (updated.count !== 1) return "stale";
          await tx.monitorCheck.create({ data: { id: attemptId, monitorId: candidate.id, ...outcome } });
          signal.throwIfAborted();
          return "saved";
        }, { maxWait: 1000, timeout: 2000 });
      } catch {
        if (signal.aborted) return "stale";
        // A lost commit response does not justify repeating the check or write.
        try {
          const committed = await prisma.monitorCheck.findUnique({
            where: { id: attemptId }, select: { monitorId: true },
          });
          if (committed?.monitorId === candidate.id) return "saved";
        } catch {
          // A failed reconciliation is also unconfirmed.
        }
        return "unconfirmed";
      }
    },
  };
}
