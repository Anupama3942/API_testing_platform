import {
  CheckSource,
  IncidentResolutionReason,
  IncidentStatus,
  NotificationEventType,
  Prisma,
} from "@prisma/client";
import { database } from "../config/database";
import { monitorChanges } from "../monitoring/monitor-changes";
import { boundedTransaction, monitorReadFence } from "../monitoring/monitor-transaction";
import type { SafeCheckErrorCode } from "./analytics.contracts";
import {
  buildPaginationMeta,
  computeOffset,
  emptyProvenanceCounts,
  sanitizeErrorCode,
} from "./analytics-math";
import {
  INCIDENT_PAGINATION,
} from "./incident.contracts";
import type {
  IncidentCounts,
  IncidentDetailData,
  IncidentItem,
  IncidentListData,
} from "./incident.contracts";
import {
  buildIncidentProvenanceMetadata,
  computeIncidentDurationSeconds,
  decideIncidentTransition,
  sanitizeIncidentDisplayText,
} from "./incident-lifecycle";
import type { CheckRecordSnapshot } from "./incident-lifecycle";
import { createIncidentNotification } from "./notification.service";
import type { ListIncidentsQuery } from "../validators/incident.validator";

const monitorProjectionSelect = {
  id: true,
  name: true,
  method: true,
  isActive: true,
  status: true,
  statusSource: true,
} satisfies Prisma.MonitorSelect;

const incidentSelect = {
  id: true,
  monitorId: true,
  source: true,
  status: true,
  errorCode: true,
  title: true,
  description: true,
  failureCount: true,
  startedAt: true,
  lastFailedAt: true,
  resolvedAt: true,
  resolutionReason: true,
  openedByCheckId: true,
  lastCheckId: true,
  resolvedByCheckId: true,
  createdAt: true,
  updatedAt: true,
  monitor: { select: monitorProjectionSelect },
} satisfies Prisma.IncidentSelect;

type RawIncidentRow = Prisma.IncidentGetPayload<{ select: typeof incidentSelect }>;

function serializeIncident(row: RawIncidentRow): IncidentItem {
  const errorCode: SafeCheckErrorCode | null = row.errorCode
    ? sanitizeErrorCode(row.errorCode)
    : null;
  const text = sanitizeIncidentDisplayText({
    source: row.source,
    errorCode,
    title: row.title,
    description: row.description,
  });

  return {
    id: row.id,
    monitorId: row.monitorId,
    monitor: row.monitor,
    source: row.source,
    status: row.status,
    errorCode: row.source === CheckSource.UNKNOWN && row.errorCode ? "LEGACY_ERROR" : errorCode,
    title: text.title,
    description: text.description,
    failureCount: row.failureCount,
    startedAt: row.startedAt.toISOString(),
    lastFailedAt: row.lastFailedAt ? row.lastFailedAt.toISOString() : null,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    durationSeconds: computeIncidentDurationSeconds(row.startedAt, row.resolvedAt),
    resolutionReason: row.resolutionReason,
    openedByCheckId: row.openedByCheckId,
    lastCheckId: row.lastCheckId,
    resolvedByCheckId: row.resolvedByCheckId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Evaluates and applies incident transitions atomically inside the check persistence transaction.
 * Caller must already hold the monitor's exclusive write fence.
 */
export async function evaluateIncidentForCheck(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    monitorId: string;
    configResetAt: Date | null;
    currentCheck: CheckRecordSnapshot;
  },
): Promise<void> {
  const { userId, monitorId, configResetAt, currentCheck } = input;
  if (currentCheck.source === CheckSource.UNKNOWN) return;

  const [recentChecks, openIncident, latestResolved] = await Promise.all([
    tx.monitorCheck.findMany({
      where: { monitorId, source: currentCheck.source },
      orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
      take: 2,
      select: {
        id: true,
        status: true,
        source: true,
        errorMessage: true,
        checkedAt: true,
      },
    }),
    tx.incident.findFirst({
      where: { monitorId, source: currentCheck.source, status: IncidentStatus.OPEN },
      select: {
        id: true,
        startedAt: true,
        lastFailedAt: true,
        openedByCheckId: true,
        lastCheckId: true,
        failureCount: true,
        errorCode: true,
      },
    }),
    tx.incident.findFirst({
      where: { monitorId, source: currentCheck.source, status: IncidentStatus.RESOLVED },
      orderBy: [{ resolvedAt: "desc" }, { id: "desc" }],
      select: { resolvedAt: true },
    }),
  ]);

  const decision = decideIncidentTransition({
    currentCheck,
    recentChecks,
    openIncident,
    configResetAt,
    latestResolvedAt: latestResolved?.resolvedAt ?? null,
  });

  if (decision.action === "NOOP") return;

  if (decision.action === "OPEN") {
    const created = await tx.incident.create({
      data: {
        monitorId,
        source: currentCheck.source,
        status: IncidentStatus.OPEN,
        errorCode: decision.errorCode,
        title: decision.title,
        description: decision.description,
        failureCount: decision.failureCount,
        startedAt: decision.startedAt,
        lastFailedAt: decision.lastFailedAt,
        openedByCheckId: decision.openedByCheckId,
        lastCheckId: decision.lastCheckId,
      },
      select: { id: true },
    });
    await createIncidentNotification(tx, {
      userId,
      incidentId: created.id,
      eventType: NotificationEventType.INCIDENT_OPENED,
      source: currentCheck.source,
      errorCode: decision.errorCode,
    });
    return;
  }

  if (decision.action === "UPDATE_OPEN") {
    await tx.incident.update({
      where: { id: decision.incidentId },
      data: {
        errorCode: decision.errorCode,
        title: decision.title,
        description: decision.description,
        failureCount: decision.failureCount,
        lastFailedAt: decision.lastFailedAt,
        lastCheckId: decision.lastCheckId,
      },
    });
    return;
  }

  const resolved = await tx.incident.update({
    where: { id: decision.incidentId },
    data: {
      status: IncidentStatus.RESOLVED,
      resolvedAt: decision.resolvedAt,
      resolvedByCheckId: decision.resolvedByCheckId,
      resolutionReason: decision.resolutionReason,
    },
    select: { id: true, errorCode: true },
  });
  await createIncidentNotification(tx, {
    userId,
    incidentId: resolved.id,
    eventType: NotificationEventType.INCIDENT_RESOLVED,
    source: currentCheck.source,
    errorCode: resolved.errorCode ? sanitizeErrorCode(resolved.errorCode) : null,
    resolutionReason: decision.resolutionReason,
  });
}

/**
 * Closes any OPEN incidents on a monitor when a check-affecting configuration reset occurs,
 * keeping `resolvedAt >= startedAt` even under minor clock skew.
 */
export async function resolveIncidentsOnConfigReset(
  tx: Prisma.TransactionClient,
  userId: string,
  monitorId: string,
  resetAt: Date,
): Promise<void> {
  const openIncidents = await tx.incident.findMany({
    where: { monitorId, status: IncidentStatus.OPEN },
    select: { id: true, source: true, errorCode: true, startedAt: true },
  });
  for (const incident of openIncidents) {
    const resolvedAt = incident.startedAt.getTime() > resetAt.getTime()
      ? incident.startedAt
      : resetAt;
    await tx.incident.update({
      where: { id: incident.id },
      data: {
        status: IncidentStatus.RESOLVED,
        resolvedAt,
        resolutionReason: IncidentResolutionReason.CONFIG_RESET,
      },
    });
    await createIncidentNotification(tx, {
      userId,
      incidentId: incident.id,
      eventType: NotificationEventType.INCIDENT_RESOLVED,
      source: incident.source,
      errorCode: incident.errorCode ? sanitizeErrorCode(incident.errorCode) : null,
      resolutionReason: IncidentResolutionReason.CONFIG_RESET,
    });
  }
}

export async function listIncidents(
  userId: string,
  query: ListIncidentsQuery,
): Promise<IncidentListData> {
  const monitorId = query.monitorId?.toLowerCase();
  const offset = computeOffset(query.page, query.limit, INCIDENT_PAGINATION.maxOffset);

  if (monitorId) {
    // Verify ownership before settleRead so missing and non-owned filters never leak quarantine state.
    await boundedTransaction(database, (tx) =>
      tx.monitor.findUniqueOrThrow({
        where: { id: monitorId, userId },
        select: { id: true },
      }),
    );
  }

  await monitorChanges.settleRead(userId, monitorId);
  return boundedTransaction(
    database,
    async (tx) => {
      if (monitorId) {
        // Verify ownership first so missing and non-owned monitor filters return identical 404.
        await tx.monitor.findUniqueOrThrow({
          where: { id: monitorId, userId },
          select: { id: true },
        });
      }
      await monitorReadFence(tx, userId, monitorId);
      monitorChanges.assertReadable(userId, monitorId);

      const baseWhere: Prisma.IncidentWhereInput = {
        monitor: { userId },
        ...(monitorId ? { monitorId } : {}),
      };

      const sourceWhere: Prisma.IncidentWhereInput = {
        ...baseWhere,
        source: query.source,
      };

      const listWhere: Prisma.IncidentWhereInput = {
        ...sourceWhere,
        ...(query.status ? { status: query.status } : {}),
      };

      const [groupedBySource, openCount, resolvedCount, total] = await Promise.all([
        tx.incident.groupBy({
          by: ["source"],
          where: baseWhere,
          _count: { _all: true },
        }),
        tx.incident.count({ where: { ...sourceWhere, status: IncidentStatus.OPEN } }),
        tx.incident.count({ where: { ...sourceWhere, status: IncidentStatus.RESOLVED } }),
        tx.incident.count({ where: listWhere }),
      ]);

      const provenanceCounts = emptyProvenanceCounts();
      for (const row of groupedBySource) {
        provenanceCounts[row.source] = row._count._all;
      }

      const counts: IncidentCounts = {
        open: openCount,
        resolved: resolvedCount,
        total: openCount + resolvedCount,
      };

      const pagination = buildPaginationMeta(query.page, query.limit, total);
      const rows =
        query.page <= pagination.totalPages
          ? await tx.incident.findMany({
              where: listWhere,
              select: incidentSelect,
              orderBy: [{ startedAt: "desc" }, { id: "desc" }],
              skip: offset,
              take: query.limit,
            })
          : [];

      return {
        provenance: buildIncidentProvenanceMetadata(query.source),
        counts,
        provenanceCounts,
        incidents: rows.map(serializeIncident),
        pagination,
      };
    },
    Prisma.TransactionIsolationLevel.RepeatableRead,
  );
}

export async function getIncidentById(
  userId: string,
  id: string,
): Promise<IncidentDetailData> {
  const key = id.toLowerCase();

  // Preflight ownership check avoids exposing lock/quarantine state for another tenant's incident.
  const preflight = await boundedTransaction(database, (tx) =>
    tx.incident.findFirst({
      where: { id: key, monitor: { userId } },
      select: { id: true, monitorId: true },
    }),
  );
  if (!preflight) {
    throw new Prisma.PrismaClientKnownRequestError("Incident not found", {
      code: "P2025",
      clientVersion: Prisma.prismaVersion.client,
    });
  }

  await monitorChanges.settleRead(userId, preflight.monitorId);
  return boundedTransaction(
    database,
    async (tx) => {
      await monitorReadFence(tx, userId, preflight.monitorId);
      monitorChanges.assertReadable(userId, preflight.monitorId);
      const row = await tx.incident.findFirst({
        where: { id: key, monitor: { userId } },
        select: incidentSelect,
      });
      if (!row) {
        throw new Prisma.PrismaClientKnownRequestError("Incident not found", {
          code: "P2025",
          clientVersion: Prisma.prismaVersion.client,
        });
      }
      const incident = serializeIncident(row);
      return {
        provenance: buildIncidentProvenanceMetadata(row.source),
        incident,
      };
    },
    Prisma.TransactionIsolationLevel.RepeatableRead,
  );
}
