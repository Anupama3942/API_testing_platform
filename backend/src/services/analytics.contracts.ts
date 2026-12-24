import type { CheckSource, CheckStatus, HttpMethod, MonitorStatus } from "@prisma/client";

export const ANALYTICS_RANGES = ["24h", "7d", "30d"] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export const ANALYTICS_BUCKET_SIZES = ["1h", "6h", "1d"] as const;
export type AnalyticsBucketSize = (typeof ANALYTICS_BUCKET_SIZES)[number];

export const SAFE_CHECK_ERROR_CODES = [
  "UNEXPECTED_STATUS",
  "REDIRECT_REFUSED",
  "TIMEOUT",
  "NETWORK_FAILURE",
  "LEGACY_ERROR",
] as const;
export type SafeCheckErrorCode = (typeof SAFE_CHECK_ERROR_CODES)[number];

export const SMALL_SAMPLE_THRESHOLD = 20;

export const CHECK_HISTORY_PAGINATION = {
  defaultPage: 1,
  defaultLimit: 20,
  maxPage: 500,
  maxLimit: 100,
  maxOffset: 10_000,
} as const;

export const OVERVIEW_PAGINATION = {
  defaultPage: 1,
  defaultLimit: 10,
  maxPage: 101,
  maxLimit: 50,
  maxOffset: 1_000,
} as const;

/**
 * Describes what the stored `CheckSource` column represents without asserting
 * independent attestation or continuous availability.
 */
export type CheckProvenanceClass =
  | "LIVE_RECORDED"
  | "SIMULATED_FIXTURE"
  | "UNKNOWN_LEGACY";

export type ProvenanceAttestationStatus = "UNATTESTED";

export interface AnalyticsProvenance {
  source: CheckSource;
  provenanceClass: CheckProvenanceClass;
  eligibleForLiveAnalytics: boolean;
  attestationStatus: ProvenanceAttestationStatus;
  disclaimer: string;
}

export interface AnalyticsMeasurementBasis {
  successRateBasis: "OBSERVED_CHECKS_ONLY";
  latencyPolicy: "MEASURED_RESPONSES_INCLUDING_HTTP_DOWN";
  smallSampleThreshold: typeof SMALL_SAMPLE_THRESHOLD;
  includesHistoryAcrossConfigResets: true;
}

export interface AnalyticsTimeWindow {
  range: AnalyticsRange;
  start: string;
  end: string;
  boundary: "HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE";
}

export interface AnalyticsBucketWindow extends AnalyticsTimeWindow {
  bucketSize: AnalyticsBucketSize;
  bucketSeconds: number;
  bucketCount: number;
}

/**
 * Intentionally omits destination `url` and raw diagnostics so analytics
 * responses never expose configuration secrets or legacy error text.
 */
export interface AnalyticsMonitorProjection {
  id: string;
  name: string;
  method: HttpMethod;
  isActive: boolean;
  status: MonitorStatus;
  statusSource: CheckSource;
}

/** Raw row counts per source only; never blended rates or latencies. */
export type ProvenanceCounts = Record<CheckSource, number>;

export interface LatencySummary {
  sampleCount: number;
  excludedCount: number;
  isLowSample: boolean;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

export interface AnalyticsSummary {
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  observedSuccessRate: number | null;
  latency: LatencySummary;
}

export interface AnalyticsSeriesPoint {
  bucketStart: string;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  observedSuccessRate: number | null;
  avgResponseTimeMs: number | null;
  p95ResponseTimeMs: number | null;
  latencySampleCount: number;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface MonitorCheckHistoryItem {
  id: string;
  monitorId: string;
  status: CheckStatus;
  source: CheckSource;
  statusCode: number | null;
  responseTime: number | null;
  errorCode: SafeCheckErrorCode | null;
  checkedAt: string;
}

export interface MonitorChecksMeta {
  monitor: AnalyticsMonitorProjection;
  window: AnalyticsTimeWindow;
  provenance: AnalyticsProvenance;
}

export interface MonitorAnalyticsData {
  monitor: AnalyticsMonitorProjection;
  window: AnalyticsBucketWindow;
  provenance: AnalyticsProvenance;
  basis: AnalyticsMeasurementBasis;
  hasData: boolean;
  summary: AnalyticsSummary;
  provenanceCounts: ProvenanceCounts;
  series: AnalyticsSeriesPoint[];
}

export interface AnalyticsOverviewMonitorRow extends AnalyticsMonitorProjection {
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  observedSuccessRate: number | null;
  avgResponseTimeMs: number | null;
  p95ResponseTimeMs: number | null;
  provenanceCounts: ProvenanceCounts;
}

export interface MonitorCounts {
  total: number;
  active: number;
  disabled: number;
}

export interface AnalyticsOverviewData {
  window: AnalyticsBucketWindow;
  provenance: AnalyticsProvenance;
  basis: AnalyticsMeasurementBasis;
  hasData: boolean;
  monitorCounts: MonitorCounts;
  summary: AnalyticsSummary;
  provenanceCounts: ProvenanceCounts;
  series: AnalyticsSeriesPoint[];
  monitors: AnalyticsOverviewMonitorRow[];
  pagination: PaginationMeta;
}
