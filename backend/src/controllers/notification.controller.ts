import { Prisma } from "@prisma/client";
import type { ErrorRequestHandler, Request, Response } from "express";
import type { ZodError } from "zod";

import { MonitorWriteError } from "../monitoring/monitor-changes";
import * as notifications from "../services/notification.service";
import {
  listNotificationsQuerySchema,
  notificationParamsSchema,
  unreadCountQuerySchema,
} from "../validators/notification.validator";

type AuthenticatedResponse = Response<unknown, { userId: string }>;

function sendValidationError(res: Response, error: ZodError): void {
  res.status(400).json({
    success: false,
    message: "Validation failed",
    errors: error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.code === "unrecognized_keys" ? "Unexpected fields" : issue.message,
    })),
  });
}

export async function list(req: Request, res: AuthenticatedResponse): Promise<void> {
  const query = listNotificationsQuerySchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const data = await notifications.listNotifications(res.locals.userId, query.data);
  res.status(200).json({ success: true, data });
}

export async function unreadCount(req: Request, res: AuthenticatedResponse): Promise<void> {
  const query = unreadCountQuerySchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const data = await notifications.getUnreadNotificationCount(res.locals.userId, query.data);
  res.status(200).json({ success: true, data });
}

export async function markRead(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = notificationParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  const data = await notifications.markNotificationRead(res.locals.userId, params.data.id);
  res.status(200).json({ success: true, data });
}

export const handleNotificationError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
    res.status(404).json({ success: false, message: "Notification unavailable" });
    return;
  }

  if (error instanceof MonitorWriteError) {
    const busy = error.code === "MONITOR_BUSY";
    if (busy) res.set("Retry-After", "1");
    res.status(503).json({
      success: false,
      code: error.code,
      message: busy
        ? "Notifications temporarily unavailable"
        : "Monitor change outcome could not be confirmed",
    });
    return;
  }

  if (
    error instanceof Error &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 400 &&
    error.status < 500
  ) {
    res.status(400).json({ success: false, message: "Invalid request" });
    return;
  }

  console.error("Notification operation failed");
  res.status(500).json({ success: false, message: "Internal server error" });
};
