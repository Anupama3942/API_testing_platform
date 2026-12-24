import { Prisma } from "@prisma/client";
import type { ErrorRequestHandler, Request, Response } from "express";
import type { ZodError } from "zod";

import { MonitorWriteError } from "../monitoring/monitor-changes";
import * as preferences from "../services/notification-preference.service";
import { updateNotificationPreferencesSchema } from "../validators/notification-preference.validator";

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

export async function get(_req: Request, res: AuthenticatedResponse): Promise<void> {
  const data = await preferences.getNotificationPreferences(res.locals.userId);
  res.status(200).json({ success: true, data });
}

export async function update(req: Request, res: AuthenticatedResponse): Promise<void> {
  const body = updateNotificationPreferencesSchema.safeParse(req.body);
  if (!body.success) {
    sendValidationError(res, body.error);
    return;
  }

  const data = await preferences.updateNotificationPreferences(res.locals.userId, body.data);
  res.status(200).json({ success: true, data });
}

export const handleNotificationPreferenceError: ErrorRequestHandler = (
  error: unknown,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof MonitorWriteError) {
    const busy = error.code === "MONITOR_BUSY";
    if (busy) res.set("Retry-After", "1");
    res.status(503).json({
      success: false,
      code: error.code,
      message: busy
        ? "Notification preferences temporarily unavailable"
        : "Notification preference outcome could not be confirmed",
    });
    return;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
    res.status(401).json({ success: false, message: "User account unavailable" });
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

  console.error("Notification preference operation failed");
  res.status(500).json({ success: false, message: "Internal server error" });
};
