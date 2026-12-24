import { CheckSource, NotificationEventType } from "@prisma/client";
import { z } from "zod";
import { NOTIFICATION_PAGINATION } from "../services/notification.contracts";

const positiveCanonicalInt = z
  .string()
  .regex(/^[1-9]\d{0,5}$/, "Expected a positive integer")
  .transform(Number);

export const notificationParamsSchema = z.strictObject({
  id: z.uuid(),
});

export const unreadCountQuerySchema = z.strictObject({
  source: z.enum(CheckSource).optional(),
});

export const listNotificationsQuerySchema = z
  .strictObject({
    source: z.enum(CheckSource).optional(),
    eventType: z.enum(NotificationEventType).optional(),
    unreadOnly: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .optional(),
    page: positiveCanonicalInt
      .pipe(z.number().int().min(1).max(NOTIFICATION_PAGINATION.maxPage))
      .default(NOTIFICATION_PAGINATION.defaultPage),
    limit: positiveCanonicalInt
      .pipe(z.number().int().min(1).max(NOTIFICATION_PAGINATION.maxLimit))
      .default(NOTIFICATION_PAGINATION.defaultLimit),
  })
  .refine(
    (query) => (query.page - 1) * query.limit <= NOTIFICATION_PAGINATION.maxOffset,
    {
      path: ["page"],
      message: `Pagination offset must not exceed ${NOTIFICATION_PAGINATION.maxOffset}`,
    },
  );

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
export type UnreadCountQuery = z.infer<typeof unreadCountQuerySchema>;
