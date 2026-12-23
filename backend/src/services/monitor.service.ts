import { CheckSource, MonitorStatus, Prisma } from "@prisma/client";

import { database, queryDatabase } from "../config/database";
import { MonitorWriteError, monitorChanges } from "../monitoring/monitor-changes";
import { boundedTransaction, monitorTransaction } from "../monitoring/monitor-transaction";
import type {
  CreateMonitorInput,
  ListMonitorsInput,
  UpdateMonitorInput,
} from "../validators/monitor.validator";

export function createMonitor(userId: string, input: CreateMonitorInput) {
  const { name, url, method, interval, timeout, expectedStatus, isActive } = input;

  return queryDatabase((db) => db.monitor.create({
    data: {
      userId, name, url, method, interval, timeout, expectedStatus, isActive,
      status: MonitorStatus.PENDING,
    },
  }));
}

export function listMonitors(userId: string, input: ListMonitorsInput) {
  const { page, limit, search, status, isActive } = input;
  const where: Prisma.MonitorWhereInput = { userId, status, isActive };

  if (search) {
    // Treat SQL LIKE metacharacters as literal characters in the search term.
    where.name = { contains: search.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" };
  }

  return database.$transaction(async (tx) => {
    const total = await tx.monitor.count({ where });
    const totalPages = Math.ceil(total / limit);
    const monitors = page <= totalPages ? await tx.monitor.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }) : [];

    return { monitors, pagination: { page, limit, total, totalPages } };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export function getMonitor(userId: string, id: string) {
  return queryDatabase((db) => db.monitor.findUniqueOrThrow({ where: { id, userId } }));
}

const mutations = new Set<Promise<unknown>>();

export async function drainMonitorMutations(): Promise<void> {
  await Promise.allSettled(mutations);
}

function mutate<T>(
  userId: string, id: string, signal: AbortSignal | undefined, operation: (coordinated: boolean) => Promise<T>,
): Promise<T> {
  const pending = run();
  mutations.add(pending);
  const remove = () => { mutations.delete(pending); };
  void pending.then(remove, remove);
  return pending;

  async function run(): Promise<T> {
    if (!monitorChanges.enabled) return operation(false);
    const where = { id, userId };
    await monitorChanges.preflight(() => boundedTransaction(database, (tx) =>
      tx.monitor.findUniqueOrThrow({ where, select: { id: true } })), signal);
    const key = id.toLowerCase();
    return monitorChanges.exclusive(key, async () => {
      try {
        return await operation(true);
      } catch (error) {
        if (error instanceof MonitorWriteError && error.code === "MONITOR_WRITE_UNCONFIRMED") {
          monitorChanges.invalidate(key);
        }
        throw error;
      }
    }, signal);
  }
}

export function updateMonitor(userId: string, id: string, input: UpdateMonitorInput, signal?: AbortSignal) {
  return mutate(userId, id, signal, (coordinated) => updateOwnedMonitor(userId, id, input, coordinated, signal));
}

async function updateOwnedMonitor(
  userId: string, id: string, input: UpdateMonitorInput, coordinated: boolean, signal?: AbortSignal,
) {
  const where = { id, userId };
  const { name, url, method, interval, timeout, expectedStatus, isActive } = input;
  const attempts = 3;

  for (let attempt = 1; ; attempt++) {
    try {
      // Compare and update together so concurrent edits cannot use a stale baseline.
      const { monitor, invalidate } = await monitorTransaction(database, id, coordinated, async (tx, willWrite) => {
        const current = await tx.monitor.findUniqueOrThrow({
          where,
          select: { url: true, method: true, timeout: true, expectedStatus: true, interval: true, isActive: true },
        });
        const changedCheck = (url !== undefined && url !== current.url) ||
          (method !== undefined && method !== current.method) ||
          (timeout !== undefined && timeout !== current.timeout) ||
          (expectedStatus !== undefined && expectedStatus !== current.expectedStatus);

        willWrite();
        const monitor = await tx.monitor.update({
          where,
          data: {
            name, url, method, interval, timeout, expectedStatus, isActive,
            status: changedCheck ? MonitorStatus.PENDING : undefined,
            statusSource: changedCheck ? CheckSource.UNKNOWN : undefined,
          },
        });
        return {
          monitor,
          invalidate: changedCheck || (interval !== undefined && interval !== current.interval) ||
            (isActive !== undefined && isActive !== current.isActive),
        };
      }, { signal, serializable: true });
      if (invalidate) monitorChanges.invalidate(id.toLowerCase());
      return monitor;
    } catch (error) {
      const writeConflict = error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034";
      // Only retry a confirmed rollback. Coordinated work gets one transaction budget.
      if (!writeConflict || coordinated || attempt >= attempts) {
        throw error;
      }
    }
  }
}

export function deleteMonitor(userId: string, id: string, signal?: AbortSignal) {
  return mutate(userId, id, signal, async (coordinated) => {
    const deleted = await monitorTransaction(database, id, coordinated, (tx, willWrite) => {
      willWrite();
      return tx.monitor.delete({ where: { id, userId }, select: { id: true } });
    }, { signal });
    monitorChanges.invalidate(id.toLowerCase());
    return deleted;
  });
}
