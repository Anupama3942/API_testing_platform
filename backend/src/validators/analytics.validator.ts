import { CheckSource, CheckStatus } from "@prisma/client";
import { z } from "zod";

import {
  ANALYTICS_RANGES,
  CHECK_HISTORY_PAGINATION,
  OVERVIEW_PAGINATION,
} from "../services/analytics.contracts";
export { monitorParamsSchema } from "./monitor.validator";

// Accept only canonical positive decimal integers (no signs, leading zeros, decimals, or whitespace).
function boundedQueryInteger(max: number, fieldName: string) {
  return z
    .string()
    .regex(/^[1-9]\d{0,5}$/, `${fieldName} must be a positive integer`)
    .transform(Number)
    .pipe(z.number().int().min(1).max(max));
}

function withOffsetBound<T extends { page: number; limit: number }>(
  schema: z.ZodType<T>,
  maxOffset: number
) {
  return schema.refine(
    ({ page, limit }) => Number.isSafeInteger((page - 1) * limit) && (page - 1) * limit <= maxOffset,
    {
      path: ["page"],
      message: `Pagination offset must not exceed ${maxOffset}`,
    }
  );
}

const rangeField = z.enum(ANALYTICS_RANGES).default("24h");
// Fail closed: default to LIVE-recorded rows and reject mixed values such as "ALL".
const sourceField = z.enum(CheckSource).default(CheckSource.LIVE);

export const monitorAnalyticsQuerySchema = z.strictObject({
  range: rangeField,
  source: sourceField,
});

export const monitorChecksQuerySchema = withOffsetBound(
  z.strictObject({
    range: rangeField,
    source: sourceField,
    status: z.enum(CheckStatus).optional(),
    page: boundedQueryInteger(CHECK_HISTORY_PAGINATION.maxPage, "page")
      .default(CHECK_HISTORY_PAGINATION.defaultPage),
    limit: boundedQueryInteger(CHECK_HISTORY_PAGINATION.maxLimit, "limit")
      .default(CHECK_HISTORY_PAGINATION.defaultLimit),
  }),
  CHECK_HISTORY_PAGINATION.maxOffset
);

export const analyticsOverviewQuerySchema = withOffsetBound(
  z.strictObject({
    range: rangeField,
    source: sourceField,
    page: boundedQueryInteger(OVERVIEW_PAGINATION.maxPage, "page")
      .default(OVERVIEW_PAGINATION.defaultPage),
    limit: boundedQueryInteger(OVERVIEW_PAGINATION.maxLimit, "limit")
      .default(OVERVIEW_PAGINATION.defaultLimit),
  }),
  OVERVIEW_PAGINATION.maxOffset
);

export type MonitorAnalyticsQuery = z.infer<typeof monitorAnalyticsQuerySchema>;
export type MonitorChecksQuery = z.infer<typeof monitorChecksQuerySchema>;
export type AnalyticsOverviewQuery = z.infer<typeof analyticsOverviewQuerySchema>;
