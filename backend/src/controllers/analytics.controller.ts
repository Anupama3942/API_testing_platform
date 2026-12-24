import type { Request, Response } from "express";
import type { ZodError } from "zod";

import * as analytics from "../services/analytics.service";
import {
  analyticsOverviewQuerySchema,
  monitorAnalyticsQuerySchema,
  monitorChecksQuerySchema,
  monitorParamsSchema,
} from "../validators/analytics.validator";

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

export async function getChecks(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = monitorParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  const query = monitorChecksQuerySchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const { checks: data, meta, pagination } = await analytics.getMonitorChecks(
    res.locals.userId,
    params.data.id,
    query.data,
  );
  res.status(200).json({ success: true, data, meta, pagination });
}

export async function getMonitorAnalytics(req: Request, res: AuthenticatedResponse): Promise<void> {
  const params = monitorParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidationError(res, params.error);
    return;
  }

  const query = monitorAnalyticsQuerySchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const data = await analytics.getMonitorAnalytics(
    res.locals.userId,
    params.data.id,
    query.data,
  );
  res.status(200).json({ success: true, data });
}

export async function getOverview(req: Request, res: AuthenticatedResponse): Promise<void> {
  const query = analyticsOverviewQuerySchema.safeParse(req.query);
  if (!query.success) {
    sendValidationError(res, query.error);
    return;
  }

  const data = await analytics.getAnalyticsOverview(res.locals.userId, query.data);
  res.status(200).json({ success: true, data });
}
