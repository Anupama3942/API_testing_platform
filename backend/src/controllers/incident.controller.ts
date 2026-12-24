import { Prisma } from "@prisma/client";
import type { ErrorRequestHandler, Request, Response } from "express";
import type { ZodError } from "zod";

import { MonitorWriteError } from "../monitoring/monitor-changes";
import * as incidents from "../services/incident.service";
import {
  incidentParamsSchema,
  listIncidentsQuerySchema,
} from "../validators/incident.validator";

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
  const query = listIncidentsQuerySchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const data = await incidents.listIncidents(res.locals.userId, query.data);
  res.status(200).json({ success: true, data });
}

export async function getById(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = incidentParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  const data = await incidents.getIncidentById(res.locals.userId, params.data.id);
  res.status(200).json({ success: true, data });
}

export const handleIncidentError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
    res.status(404).json({ success: false, message: "Incident unavailable" });
    return;
  }

  if (error instanceof MonitorWriteError) {
    const busy = error.code === "MONITOR_BUSY";
    if (busy) res.set("Retry-After", "1");
    res.status(503).json({
      success: false,
      code: error.code,
      message: busy
        ? "Incident data temporarily unavailable"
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

  console.error("Incident operation failed");
  res.status(500).json({ success: false, message: "Internal server error" });
};
