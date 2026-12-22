import { MonitorStatus, Prisma } from "@prisma/client";

import prisma from "../config/database";
import { monitorChanges } from "../monitoring/monitor-changes";
import type {
  CreateMonitorInput,
  ListMonitorsInput,
  UpdateMonitorInput,
} from "../validators/monitor.validator";

export function createMonitor(userId: string, input: CreateMonitorInput) {
  const { name, url, method, interval, timeout, expectedStatus, isActive } = input;

  return prisma.monitor.create({
    data: {
      userId, name, url, method, interval, timeout, expectedStatus, isActive,
      status: MonitorStatus.PENDING,
    },
  });
}

export function listMonitors(userId: string, input: ListMonitorsInput) {
  const { page, limit, search, status, isActive } = input;
  const where: Prisma.MonitorWhereInput = { userId, status, isActive };

  if (search) {
    // Treat SQL LIKE metacharacters as literal characters in the search term.
    where.name = { contains: search.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" };
  }

  return prisma.$transaction(async (tx) => {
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
  return prisma.monitor.findUniqueOrThrow({ where: { id, userId } });
}

export async function updateMonitor(userId: string, id: string, input: UpdateMonitorInput) {
  return monitorChanges.exclusive(id, () => updateOwnedMonitor(userId, id, input));
}

async function updateOwnedMonitor(userId: string, id: string, input: UpdateMonitorInput) {
  const where = { id, userId };
  const { name, url, method, interval, timeout, expectedStatus, isActive } = input;
  const attempts = 3;

  for (let attempt = 1; ; attempt++) {
    try {
      // Compare and update together so concurrent edits cannot use a stale baseline.
      const { monitor, invalidate } = await prisma.$transaction(async (tx) => {
        const current = await tx.monitor.findUniqueOrThrow({
          where,
          select: { url: true, method: true, timeout: true, expectedStatus: true, interval: true, isActive: true },
        });
        const changedCheck = (url !== undefined && url !== current.url) ||
          (method !== undefined && method !== current.method) ||
          (timeout !== undefined && timeout !== current.timeout) ||
          (expectedStatus !== undefined && expectedStatus !== current.expectedStatus);

        const monitor = await tx.monitor.update({
          where,
          data: {
            name, url, method, interval, timeout, expectedStatus, isActive,
            status: changedCheck ? MonitorStatus.PENDING : undefined,
          },
        });
        return {
          monitor,
          invalidate: changedCheck || (interval !== undefined && interval !== current.interval) ||
            (isActive !== undefined && isActive !== current.isActive),
        };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if (invalidate) monitorChanges.invalidate(id);
      return monitor;
    } catch (error) {
      const writeConflict = error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034";
      if (!writeConflict || attempt >= attempts) {
        throw error;
      }
    }
  }
}

export function deleteMonitor(userId: string, id: string) {
  return monitorChanges.exclusive(id, async () => {
    const deleted = await prisma.monitor.delete({ where: { id, userId }, select: { id: true } });
    monitorChanges.invalidate(id);
    return deleted;
  });
}
