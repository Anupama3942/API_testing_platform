import {
  CheckSource,
  IncidentResolutionReason,
  NotificationEventType,
  Prisma,
} from "@prisma/client";
import { database } from "../config/database";
import { boundedTransaction } from "../monitoring/monitor-transaction";
import type { SafeCheckErrorCode } from "./analytics.contracts";
import {
  buildPaginationMeta,
  computeOffset,
  emptyProvenanceCounts,
  sanitizeErrorCode,
} from "./analytics-math";
import type {
  NotificationItem,
  NotificationListData,
  NotificationProvenance,
  NotificationUnreadData,
} from "./notification.contracts";
import { NOTIFICATION_PAGINATION } from "./notification.contracts";
import { isNotificationEventEnabled } from "./notification-preference.service";
import type {
  ListNotificationsQuery,
  UnreadCountQuery,
} from "../validators/notification.validator";

const monitorProjectionSelect = {
  id: true,
  name: true,
  method: true,
  isActive: true,
  status: true,
  statusSource: true,
} satisfies Prisma.MonitorSelect;

const notificationSelect = {
  id: true,
  incidentId: true,
  eventType: true,
  source: true,
  title: true,
  message: true,
  createdAt: true,
  readAt: true,
  incident: {
    select: {
      id: true,
      status: true,
      errorCode: true,
      startedAt: true,
      resolvedAt: true,
      resolutionReason: true,
      monitor: { select: monitorProjectionSelect },
    },
  },
} satisfies Prisma.NotificationSelect;

type RawNotificationRow = Prisma.NotificationGetPayload<{ select: typeof notificationSelect }>;

const OPEN_ERROR_COPY: Record<SafeCheckErrorCode | "DEFAULT", string> = {
  UNEXPECTED_STATUS: "Two consecutive checks returned an unexpected HTTP status code.",
  REDIRECT_REFUSED: "Two consecutive checks received a redirect response and were refused.",
  TIMEOUT: "Two consecutive checks exceeded the configured request timeout.",
  NETWORK_FAILURE: "Two consecutive checks failed with a sanitized network or response error.",
  LEGACY_ERROR: "Legacy incident details are redacted to avoid exposing sensitive values.",
  DEFAULT: "Two consecutive qualifying checks failed.",
};

export function buildNotificationProvenance(source: CheckSource): NotificationProvenance {
  if (source === CheckSource.LIVE) {
    return {
      source,
      provenanceClass: "LIVE_RECORDED",
      eligibleForLiveAlerts: true,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Alert generated from source=LIVE check observations only. Does not independently attest external outages or SLA compliance.",
    };
  }
  if (source === CheckSource.SIMULATED) {
    return {
      source,
      provenanceClass: "SIMULATED_FIXTURE",
      eligibleForLiveAlerts: false,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Simulated fixture alert only. Does not represent a real outage or affect LIVE incidents.",
    };
  }
  return {
    source,
    provenanceClass: "UNKNOWN_LEGACY",
    eligibleForLiveAlerts: false,
    attestationStatus: "UNATTESTED",
    disclaimer:
      "Legacy alert with unknown provenance. Original free-text details are redacted.",
  };
}

/**
 * Generates fixed, sanitized notification copy without URLs, secrets, or raw diagnostics.
 */
export function buildNotificationCopy(input: {
  eventType: NotificationEventType;
  source: CheckSource;
  errorCode: SafeCheckErrorCode | null;
  resolutionReason?: IncidentResolutionReason | null;
}): { title: string; message: string } {
  if (input.source === CheckSource.UNKNOWN) {
    return {
      title:
        input.eventType === NotificationEventType.INCIDENT_OPENED
          ? "Legacy incident opened"
          : "Legacy incident resolved",
      message: "Original diagnostic details are redacted to avoid exposing sensitive values.",
    };
  }

  const simulated = input.source === CheckSource.SIMULATED;
  const prefix = simulated ? "Simulated: " : "";

  if (input.eventType === NotificationEventType.INCIDENT_OPENED) {
    const detail = input.errorCode ? OPEN_ERROR_COPY[input.errorCode] : OPEN_ERROR_COPY.DEFAULT;
    return {
      title: `${prefix}Incident opened`,
      message: simulated ? `${detail} (Simulated fixture event, not a real outage.)` : detail,
    };
  }

  const resolutionDetail =
    input.resolutionReason === IncidentResolutionReason.CONFIG_RESET
      ? "The open incident was resolved after a check-affecting monitor configuration change."
      : "Two consecutive qualifying UP checks resolved the open incident.";
  return {
    title: `${prefix}Incident resolved`,
    message: simulated
      ? `${resolutionDetail} (Simulated fixture event, not a real recovery.)`
      : resolutionDetail,
  };
}

function serializeNotification(row: RawNotificationRow): NotificationItem {
  const safeErrorCode: SafeCheckErrorCode | null = row.incident.errorCode
    ? row.source === CheckSource.UNKNOWN
      ? "LEGACY_ERROR"
      : sanitizeErrorCode(row.incident.errorCode)
    : null;
  const copy = buildNotificationCopy({
    eventType: row.eventType,
    source: row.source,
    errorCode: safeErrorCode,
    resolutionReason: row.incident.resolutionReason,
  });

  return {
    id: row.id,
    incidentId: row.incidentId,
    eventType: row.eventType,
    source: row.source,
    provenance: buildNotificationProvenance(row.source),
    title: copy.title,
    message: copy.message,
    isRead: row.readAt !== null,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    incident: {
      id: row.incident.id,
      status: row.incident.status,
      errorCode: safeErrorCode,
      startedAt: row.incident.startedAt.toISOString(),
      resolvedAt: row.incident.resolvedAt ? row.incident.resolvedAt.toISOString() : null,
      monitor: row.incident.monitor,
    },
  };
}

/**
 * Inserts at most one notification per `(incidentId, eventType)` atomically inside the
 * caller's incident transition transaction. Retries/conflicts safely no-op via `skipDuplicates`.
 */
export async function createIncidentNotification(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    incidentId: string;
    eventType: NotificationEventType;
    source: CheckSource;
    errorCode: SafeCheckErrorCode | null;
    resolutionReason?: IncidentResolutionReason | null;
  },
): Promise<void> {
  if (input.source === CheckSource.UNKNOWN) return;
  if (!(await isNotificationEventEnabled(tx, input.userId, input.eventType))) return;
  const copy = buildNotificationCopy({
    eventType: input.eventType,
    source: input.source,
    errorCode: input.errorCode,
    resolutionReason: input.resolutionReason,
  });
  await tx.notification.createMany({
    data: [
      {
        userId: input.userId,
        incidentId: input.incidentId,
        eventType: input.eventType,
        source: input.source,
        title: copy.title,
        message: copy.message,
      },
    ],
    skipDuplicates: true,
  });
}

async function queryUnreadCounts(
  tx: Prisma.TransactionClient,
  userId: string,
  source?: CheckSource,
): Promise<NotificationUnreadData> {
  const grouped = await tx.notification.groupBy({
    by: ["source"],
    where: { userId, readAt: null },
    _count: { _all: true },
  });
  const unreadBySource = emptyProvenanceCounts();
  for (const row of grouped) {
    unreadBySource[row.source] = row._count._all;
  }
  const unreadCount = source
    ? unreadBySource[source]
    : unreadBySource.LIVE + unreadBySource.SIMULATED + unreadBySource.UNKNOWN;
  return { unreadCount, unreadBySource };
}

export async function listNotifications(
  userId: string,
  query: ListNotificationsQuery,
): Promise<NotificationListData> {
  const offset = computeOffset(query.page, query.limit, NOTIFICATION_PAGINATION.maxOffset);

  return boundedTransaction(
    database,
    async (tx) => {
      const where: Prisma.NotificationWhereInput = {
        userId,
        ...(query.source ? { source: query.source } : {}),
        ...(query.eventType ? { eventType: query.eventType } : {}),
        ...(query.unreadOnly ? { readAt: null } : {}),
      };

      const [{ unreadCount, unreadBySource }, total] = await Promise.all([
        queryUnreadCounts(tx, userId, query.source),
        tx.notification.count({ where }),
      ]);

      const pagination = buildPaginationMeta(query.page, query.limit, total);
      const rows =
        query.page <= pagination.totalPages
          ? await tx.notification.findMany({
              where,
              select: notificationSelect,
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              skip: offset,
              take: query.limit,
            })
          : [];

      return {
        notifications: rows.map(serializeNotification),
        unreadCount,
        unreadBySource,
        pagination,
      };
    },
    Prisma.TransactionIsolationLevel.RepeatableRead,
  );
}

export async function getUnreadNotificationCount(
  userId: string,
  query: UnreadCountQuery,
): Promise<NotificationUnreadData> {
  return boundedTransaction(
    database,
    (tx) => queryUnreadCounts(tx, userId, query.source),
    Prisma.TransactionIsolationLevel.ReadCommitted,
  );
}

/**
 * Idempotently marks an owned notification as read without mutating an existing `readAt`.
 * Returns P2025 (404) identically for missing and cross-tenant IDs.
 */
export async function markNotificationRead(
  userId: string,
  id: string,
): Promise<NotificationItem> {
  const key = id.toLowerCase();

  return boundedTransaction(
    database,
    async (tx) => {
      // Single atomic conditional update preserves original readAt on repeat calls and respects UTC TIMESTAMP(3).
      await tx.$executeRaw(Prisma.sql`
        UPDATE notifications
        SET "readAt" = GREATEST((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3), "createdAt")
        WHERE id = ${key}::uuid
          AND "userId" = ${userId}::uuid
          AND "readAt" IS NULL
      `);

      const row = await tx.notification.findFirst({
        where: { id: key, userId },
        select: notificationSelect,
      });
      if (!row) {
        throw new Prisma.PrismaClientKnownRequestError("Notification not found", {
          code: "P2025",
          clientVersion: Prisma.prismaVersion.client,
        });
      }
      return serializeNotification(row);
    },
    Prisma.TransactionIsolationLevel.ReadCommitted,
  );
}
