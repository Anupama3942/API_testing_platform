import { Prisma } from "@prisma/client";
import { DestinationDenied, systemClock } from "./contracts";
import type { Candidate, Clock, DispatchPermit, DispatchScope, DispatchTarget } from "./contracts";
import { boundedTransaction, monitorReadFence } from "./monitor-transaction";
import type { TransactionDatabase } from "./monitor-transaction";

const MAX_AUTHORIZATIONS = 4;
const AUTHORIZATION_MS = 750;

function sameTarget(left: DispatchTarget, right: DispatchTarget): boolean {
  return left.id === right.id && left.userId === right.userId && left.url === right.url && left.method === right.method;
}

function configuration(candidate: Candidate): string {
  return JSON.stringify([candidate.interval, candidate.timeout, candidate.expectedStatus,
    candidate.updatedAt.getTime(), candidate.latestCheck?.getTime()]);
}

export function createDispatchAuthorization(
  database: TransactionDatabase,
  stillCurrent: (candidate: Candidate) => Prisma.MonitorWhereInput,
  clock: Clock = systemClock,
) {
  const active = new Set<Promise<void>>();

  return {
    async authorize(
      candidate: Candidate, scope: DispatchScope, cancellation: AbortSignal, assertCurrent: () => void,
    ): Promise<DispatchPermit> {
      if (cancellation.aborted || active.size >= MAX_AUTHORIZATIONS || !sameTarget(candidate, scope.target)) {
        throw new DestinationDenied();
      }
      const { attemptId, grant } = scope;
      const target = { ...scope.target };
      const expectedConfiguration = configuration(candidate);
      const deadline = new AbortController();
      const signal = AbortSignal.any([cancellation, deadline.signal]);
      const expires = clock.monotonicTime() + AUTHORIZATION_MS;
      const cancelTimer = clock.schedule(() => deadline.abort(), AUTHORIZATION_MS);
      const assertAuthorized = () => {
        if (!(clock.monotonicTime() < expires)) deadline.abort();
        if (signal.aborted) throw new DestinationDenied();
      };
      const assertSnapshot = () => {
        if (!sameTarget(candidate, target) || expectedConfiguration !== configuration(candidate)) {
          throw new DestinationDenied();
        }
      };
      const task = boundedTransaction(database, async (tx) => {
        assertAuthorized();
        assertSnapshot();
        const accounts = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM users WHERE id = ${target.userId}::uuid FOR KEY SHARE NOWAIT`;
        if (accounts.length !== 1) throw new DestinationDenied();
        assertAuthorized();
        await monitorReadFence(tx, target.userId, target.id);
        assertAuthorized();
        const monitors = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM monitors WHERE id = ${target.id}::uuid
            AND "userId" = ${target.userId}::uuid FOR SHARE NOWAIT`;
        if (monitors.length !== 1) throw new DestinationDenied();
        assertAuthorized();
        assertSnapshot();
        if (!await tx.monitor.findFirst({ where: stillCurrent(candidate), select: { id: true } })) {
          throw new DestinationDenied();
        }
        assertAuthorized();
      }, Prisma.TransactionIsolationLevel.ReadCommitted);
      active.add(task);
      const release = () => { active.delete(task); };
      void task.then(release, release);

      let onAbort: () => void = () => {};
      try {
        // A caller can close its socket promptly. The database slot stays reserved until Prisma settles.
        await new Promise<void>((resolve, reject) => {
          onAbort = () => reject(new DestinationDenied());
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
          void task.then(resolve, reject);
        });
        // A successful transaction acknowledgement is required before issuing a permit.
        assertSnapshot();
        assertCurrent();
        assertAuthorized();
        let used = false;
        return {
          consume(request) {
            if (used) throw new DestinationDenied();
            used = true;
            if (request.attemptId !== attemptId || request.grant !== grant || !sameTarget(request.target, target)) {
              throw new DestinationDenied();
            }
            assertSnapshot();
            assertCurrent();
            assertAuthorized();
          },
        };
      } catch {
        deadline.abort();
        throw new DestinationDenied();
      } finally {
        signal.removeEventListener("abort", onAbort);
        cancelTimer();
      }
    },

    async drain(): Promise<void> {
      await Promise.allSettled(active);
    },
  };
}

export type DispatchAuthorization = ReturnType<typeof createDispatchAuthorization>;
