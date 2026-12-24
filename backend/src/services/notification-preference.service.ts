import { NotificationEventType, Prisma } from "@prisma/client";
import { database } from "../config/database";
import { boundedTransaction, monitorReadFence } from "../monitoring/monitor-transaction";
import type { UpdateNotificationPreferencesInput } from "../validators/notification-preference.validator";

export interface NotificationPreferencesData {
  incidentOpenedEnabled: boolean;
  incidentResolvedEnabled: boolean;
  updatedAt: string | null;
}

export const DEFAULT_NOTIFICATION_PREFERENCES = {
  incidentOpenedEnabled: true,
  incidentResolvedEnabled: true,
} as const;

interface PreferenceRow {
  incidentOpenedEnabled: boolean;
  incidentResolvedEnabled: boolean;
  updatedAt: Date;
}

/**
 * Checks whether a tenant currently wants in-app notifications for an event type.
 * Missing preference row defaults to enabled (`true`) for both existing and new users.
 */
export async function isNotificationEventEnabled(
  tx: Prisma.TransactionClient,
  userId: string,
  eventType: NotificationEventType,
): Promise<boolean> {
  const row = await tx.notificationPreference.findUnique({
    where: { userId },
    select: {
      incidentOpenedEnabled: true,
      incidentResolvedEnabled: true,
    },
  });
  if (!row) return true;
  return eventType === NotificationEventType.INCIDENT_OPENED
    ? row.incidentOpenedEnabled
    : row.incidentResolvedEnabled;
}

export async function getNotificationPreferences(
  userId: string,
): Promise<NotificationPreferencesData> {
  return boundedTransaction(
    database,
    async (tx) => {
      const row = await tx.notificationPreference.findUnique({
        where: { userId },
        select: {
          incidentOpenedEnabled: true,
          incidentResolvedEnabled: true,
          updatedAt: true,
        },
      });
      if (!row) {
        return {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          updatedAt: null,
        };
      }
      return {
        incidentOpenedEnabled: row.incidentOpenedEnabled,
        incidentResolvedEnabled: row.incidentResolvedEnabled,
        updatedAt: row.updatedAt.toISOString(),
      };
    },
    Prisma.TransactionIsolationLevel.ReadCommitted,
  );
}

/**
 * Atomically upserts tenant-scoped preferences while holding the owner's exclusive
 * `monitor-owner:<userId>` advisory transaction lock.
 *
 * Transaction-ordering policy:
 * - Check persistence and config-reset incident transitions acquire `monitor-owner:<userId>`
 *   SHARED first, then `monitor-write:<monitorId>` EXCLUSIVE.
 * - Preference updates acquire ONLY `monitor-owner:<userId>` EXCLUSIVE.
 * This prevents deadlocks and strictly linearizes every preference update against all
 * incident transitions for that tenant without blocking other tenants.
 */
export async function updateNotificationPreferences(
  userId: string,
  input: UpdateNotificationPreferencesInput,
): Promise<NotificationPreferencesData> {
  const key = userId.toLowerCase();
  const nextOpened = input.incidentOpenedEnabled ?? null;
  const nextResolved = input.incidentResolvedEnabled ?? null;

  return boundedTransaction(
    database,
    async (tx) => {
      await monitorReadFence(tx, key);
      const [row] = await tx.$queryRaw<PreferenceRow[]>(Prisma.sql`
        INSERT INTO notification_preferences (
          "userId",
          "incidentOpenedEnabled",
          "incidentResolvedEnabled",
          "createdAt",
          "updatedAt"
        )
        VALUES (
          ${key}::uuid,
          COALESCE(${nextOpened}::boolean, true),
          COALESCE(${nextResolved}::boolean, true),
          (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3),
          (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
        )
        ON CONFLICT ("userId") DO UPDATE
        SET
          "incidentOpenedEnabled" = COALESCE(${nextOpened}::boolean, notification_preferences."incidentOpenedEnabled"),
          "incidentResolvedEnabled" = COALESCE(${nextResolved}::boolean, notification_preferences."incidentResolvedEnabled"),
          "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
        RETURNING "incidentOpenedEnabled", "incidentResolvedEnabled", "updatedAt"
      `);
      return {
        incidentOpenedEnabled: row.incidentOpenedEnabled,
        incidentResolvedEnabled: row.incidentResolvedEnabled,
        updatedAt: row.updatedAt.toISOString(),
      };
    },
    Prisma.TransactionIsolationLevel.ReadCommitted,
  );
}
