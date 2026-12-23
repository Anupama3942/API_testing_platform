import { Prisma } from "@prisma/client";
import type { ErrorRequestHandler, Request, Response } from "express";
import type { ZodError } from "zod";

import * as monitors from "../services/monitor.service";
import { MonitorWriteError } from "../monitoring/monitor-changes";
import {
  createMonitorSchema,
  listMonitorsSchema,
  monitorParamsSchema,
  updateMonitorSchema,
} from "../validators/monitor.validator";

type AuthenticatedResponse = Response<unknown, { userId: string }>;

async function cancelOnClose<T>(res: Response, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  if (res.destroyed) abort();
  try {
    return await operation(controller.signal);
  } finally {
    res.off("close", abort);
  }
}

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

export async function create(req: Request, res: AuthenticatedResponse): Promise<void> {
  const body = createMonitorSchema.safeParse(req.body);
  if (!body.success) {
    sendValidationError(res, body.error);
    return;
  }

  const data = await cancelOnClose(res, (signal) => monitors.createMonitor(res.locals.userId, body.data, signal));
  res.status(201).json({ success: true, message: "Monitor created", data });
}

export async function list(req: Request, res: AuthenticatedResponse): Promise<void> {
  const query = listMonitorsSchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const { monitors: data, pagination } = await monitors.listMonitors(res.locals.userId, query.data);
  res.status(200).json({ success: true, data, pagination });
}

export async function get(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = monitorParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  const data = await monitors.getMonitor(res.locals.userId, params.data.id);
  res.status(200).json({ success: true, data });
}

export async function update(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = monitorParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  const body = updateMonitorSchema.safeParse(req.body);
  if (!body.success) {
    sendValidationError(res, body.error);
    return;
  }

  const data = await cancelOnClose(res, (signal) =>
    monitors.updateMonitor(res.locals.userId, params.data.id, body.data, signal));
  res.status(200).json({ success: true, message: "Monitor updated", data });
}

export async function remove(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = monitorParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  await cancelOnClose(res, (signal) => monitors.deleteMonitor(res.locals.userId, params.data.id, signal));
  res.status(204).end();
}

export const handleMonitorError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
    res.status(404).json({ success: false, message: "Monitor unavailable" });
    return;
  }

  if (error instanceof MonitorWriteError) {
    const busy = error.code === "MONITOR_BUSY";
    if (busy) res.set("Retry-After", "1");
    res.status(503).json({
      success: false, code: error.code,
      message: busy ? "Monitor change temporarily unavailable" : "Monitor change outcome could not be confirmed",
    });
    return;
  }

  // Express marks request parser and parameter decoding errors with a 4xx status.
  if (error instanceof Error && "status" in error && typeof error.status === "number" &&
      error.status >= 400 && error.status < 500) {
    res.status(400).json({ success: false, message: "Invalid request" });
    return;
  }

  console.error("Monitor operation failed");
  res.status(500).json({ success: false, message: "Internal server error" });
};
