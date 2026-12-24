import { randomUUID } from "node:crypto";
import { CheckSource, MonitorStatus, Prisma } from "@prisma/client";

import { confirmationDatabase, database } from "../config/database";
import { monitorChanges } from "../monitoring/monitor-changes";
import type { MonitorMutationScope } from "../monitoring/monitor-changes";
import { boundedTransaction, monitorReadFence, monitorTransaction } from "../monitoring/monitor-transaction";
import type {
  CreateMonitorInput,
  ListMonitorsInput,
  UpdateMonitorInput,
} from "../validators/monitor.validator";
import { resolveIncidentsOnConfigReset } from "./incident.service";

export function createMonitor(userId: string, input: CreateMonitorInput, signal?: AbortSignal) {
  const { name, url, method, interval, timeout, expectedStatus, isActive } = input;
  return mutate({ ownerId: userId, id: randomUUID(), create: true }, signal, (tx, id, willWrite) => {
    willWrite();
    return tx.monitor.create({ data: {
      id, userId, name, url, method, interval, timeout, expectedStatus, isActive,
      status: MonitorStatus.PENDING,
    } });
  });
}

export async function listMonitors(userId: string, input: ListMonitorsInput) {
  const { page, limit, search, status, isActive } = input;
  const where: Prisma.MonitorWhereInput = { userId, status, isActive };

  if (search) {
    // Treat SQL LIKE metacharacters as literal characters in the search term.
    where.name = { contains: search.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" };
  }

  await monitorChanges.settleRead(userId);
  return boundedTransaction(database, async (tx) => {
    // Take the owner fence before reading either count or page so both see settled application writes.
    await monitorReadFence(tx, userId);
    monitorChanges.assertReadable(userId);
    const total = await tx.monitor.count({ where });
    const totalPages = Math.ceil(total / limit);
    const monitors = page <= totalPages ? await tx.monitor.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }) : [];

    return { monitors, pagination: { page, limit, total, totalPages } };
  }, Prisma.TransactionIsolationLevel.ReadCommitted);
}

export async function getMonitor(userId: string, id: string) {
  const key = id.toLowerCase();
  await monitorChanges.settleRead(userId, key);
  const where = { id: key, userId };
  return boundedTransaction(database, async (tx) => {
    await tx.monitor.findUniqueOrThrow({ where, select: { id: true } });
    await monitorReadFence(tx, userId, key);
    monitorChanges.assertReadable(userId, key);
    return tx.monitor.findUniqueOrThrow({ where });
  });
}

function mutate<T>(
  scope: MonitorMutationScope, signal: AbortSignal | undefined,
  operation: (tx: Prisma.TransactionClient, id: string, willWrite: () => void) => Promise<T>,
  serializable = false, onCommit?: (result: T) => void,
): Promise<T> {
  const where = { id: scope.id, userId: scope.ownerId };
  const authorize = scope.create ? undefined : () => boundedTransaction(database, (tx) =>
    tx.monitor.findUniqueOrThrow({ where, select: { id: true } }));
  return monitorChanges.mutate(scope, authorize, async () => {
    const coordinated = monitorChanges.enabled;
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await monitorTransaction(database, scope.id, coordinated, (tx, willWrite) => {
          monitorChanges.assertWritable(scope);
          return operation(tx, scope.id, willWrite);
        }, {
          ...scope, signal, serializable,
          confirmation: confirmationDatabase,
          async reconcile(query) {
            // Either presence or absence is authoritative only after the same fences are reacquired.
            await query(Prisma.sql`SELECT id FROM monitors WHERE id = ${scope.id}::uuid AND "userId" = ${scope.ownerId}::uuid`);
            return true;
          },
        });
        onCommit?.(result);
        return result;
      } catch (error) {
        const rolledBack = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
        // P2034 confirms rollback. The process guard remains held by mutate() while
        // a fresh transaction rereads ownership and configuration on the next attempt.
        if (!rolledBack || !serializable || signal?.aborted || attempt >= 3) {
          throw error;
        }
      }
    }
  }, signal);
}

export async function updateMonitor(userId: string, id: string, input: UpdateMonitorInput, signal?: AbortSignal) {
  const key = id.toLowerCase();
  const where = { id: key, userId };
  const { name, url, method, interval, timeout, expectedStatus, isActive } = input;
  const { monitor } = await mutate({ ownerId: userId, id: key }, signal, async (tx, _id, willWrite) => {
    // Compare and update together so concurrent edits cannot use a stale baseline.
    const current = await tx.monitor.findUniqueOrThrow({
      where,
      select: { url: true, method: true, timeout: true, expectedStatus: true, interval: true, isActive: true },
    });
    const changedCheck = (url !== undefined && url !== current.url) ||
      (method !== undefined && method !== current.method) ||
      (timeout !== undefined && timeout !== current.timeout) ||
      (expectedStatus !== undefined && expectedStatus !== current.expectedStatus);
    const resetAt = changedCheck ? new Date() : undefined;
    willWrite();
    const monitor = await tx.monitor.update({
      where,
      data: {
        name, url, method, interval, timeout, expectedStatus, isActive,
        status: changedCheck ? MonitorStatus.PENDING : undefined,
        statusSource: changedCheck ? CheckSource.UNKNOWN : undefined,
        configResetAt: resetAt,
      },
    });
    if (resetAt) {
      await resolveIncidentsOnConfigReset(tx, userId, key, resetAt);
    }
    return {
      monitor,
      invalidate: changedCheck || (interval !== undefined && interval !== current.interval) ||
        (isActive !== undefined && isActive !== current.isActive),
    };
  }, true, ({ invalidate }) => { if (invalidate) monitorChanges.invalidate(key); });
  return monitor;
}

export async function deleteMonitor(userId: string, id: string, signal?: AbortSignal) {
  const key = id.toLowerCase();
  return mutate({ ownerId: userId, id: key }, signal, (tx, key, willWrite) => {
    willWrite();
    return tx.monitor.delete({ where: { id: key, userId }, select: { id: true } });
  }, false, () => monitorChanges.invalidate(key));
}
