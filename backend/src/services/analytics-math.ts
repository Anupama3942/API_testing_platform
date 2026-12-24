import { CheckSource } from "@prisma/client";

import {
  SMALL_SAMPLE_THRESHOLD,
} from "./analytics.contracts";
import type {
  AnalyticsBucketSize,
  AnalyticsBucketWindow,
  AnalyticsMeasurementBasis,
  AnalyticsProvenance,
  AnalyticsRange,
  AnalyticsSeriesPoint,
  AnalyticsSummary,
  LatencySummary,
  PaginationMeta,
  ProvenanceCounts,
  SafeCheckErrorCode,
} from "./analytics.contracts";

interface RangeDefinition {
  durationMs: number;
  bucketSize: AnalyticsBucketSize;
  bucketSeconds: number;
  bucketCount: number;
}

export const ANALYTICS_RANGE_DEFINITIONS: Readonly<Record<AnalyticsRange, RangeDefinition>> = {
  "24h": {
    durationMs: 24 * 60 * 60 * 1000,
    bucketSize: "1h",
    bucketSeconds: 60 * 60,
    bucketCount: 24,
  },
  "7d": {
    durationMs: 7 * 24 * 60 * 60 * 1000,
    bucketSize: "6h",
    bucketSeconds: 6 * 60 * 60,
    bucketCount: 28,
  },
  "30d": {
    durationMs: 30 * 24 * 60 * 60 * 1000,
    bucketSize: "1d",
    bucketSeconds: 24 * 60 * 60,
    bucketCount: 30,
  },
};

const ALLOWED_DIAGNOSTIC_CODES = new Set<string>([
  "UNEXPECTED_STATUS",
  "REDIRECT_REFUSED",
  "TIMEOUT",
  "NETWORK_FAILURE",
]);

export interface RawLatencyStats {
  sampleCount: number;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

export interface RawSummaryStats extends RawLatencyStats {
  totalChecks: number;
  upChecks: number;
  downChecks: number;
}

export interface RawSeriesBucketRow {
  bucketIndex: number;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  latencySampleCount: number;
  avgResponseTimeMs: number | null;
  p95ResponseTimeMs: number | null;
}

export interface RawProvenanceCountRow {
  source: CheckSource;
  count: number;
}

function assertNonNegativeSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function assertPositiveSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
}

function assertCheckCounts(totalChecks: number, upChecks: number, downChecks: number): void {
  assertNonNegativeSafeInt(totalChecks, "totalChecks");
  assertNonNegativeSafeInt(upChecks, "upChecks");
  assertNonNegativeSafeInt(downChecks, "downChecks");
  if (upChecks + downChecks !== totalChecks) {
    throw new RangeError("upChecks plus downChecks must equal totalChecks");
  }
}

export function resolveTimeWindow(
  range: AnalyticsRange,
  now: Date
): { window: AnalyticsBucketWindow; startDate: Date; endDate: Date } {
  const endMs = now.getTime();
  if (!Number.isFinite(endMs)) {
    throw new RangeError("now must be a valid Date");
  }
  const definition = ANALYTICS_RANGE_DEFINITIONS[range];
  const startDate = new Date(endMs - definition.durationMs);
  const endDate = new Date(endMs);
  return {
    window: {
      range,
      start: startDate.toISOString(),
      end: endDate.toISOString(),
      boundary: "HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE",
      bucketSize: definition.bucketSize,
      bucketSeconds: definition.bucketSeconds,
      bucketCount: definition.bucketCount,
    },
    startDate,
    endDate,
  };
}

export function buildProvenanceMetadata(source: CheckSource): AnalyticsProvenance {
  switch (source) {
    case CheckSource.LIVE:
      return {
        source: CheckSource.LIVE,
        provenanceClass: "LIVE_RECORDED",
        eligibleForLiveAnalytics: true,
        attestationStatus: "UNATTESTED",
        disclaimer:
          "Filtered strictly to rows recorded with source=LIVE. Reflects stored check observations only; source=LIVE alone does not independently attest external availability, continuous uptime, or an SLA.",
      };
    case CheckSource.SIMULATED:
      return {
        source: CheckSource.SIMULATED,
        provenanceClass: "SIMULATED_FIXTURE",
        eligibleForLiveAnalytics: false,
        attestationStatus: "UNATTESTED",
        disclaimer:
          "Filtered strictly to controlled simulated fixture checks. Does not represent real outbound requests or endpoint availability.",
      };
    case CheckSource.UNKNOWN:
      return {
        source: CheckSource.UNKNOWN,
        provenanceClass: "UNKNOWN_LEGACY",
        eligibleForLiveAnalytics: false,
        attestationStatus: "UNATTESTED",
        disclaimer:
          "Filtered strictly to checks with unknown provenance. Origin cannot be established; excluded from live analytics.",
      };
    default: {
      const unreachable: never = source;
      throw new RangeError(`Unsupported CheckSource: ${String(unreachable)}`);
    }
  }
}

export function buildMeasurementBasis(): AnalyticsMeasurementBasis {
  return {
    successRateBasis: "OBSERVED_CHECKS_ONLY",
    latencyPolicy: "MEASURED_RESPONSES_INCLUDING_HTTP_DOWN",
    smallSampleThreshold: SMALL_SAMPLE_THRESHOLD,
    includesHistoryAcrossConfigResets: true,
  };
}

export function emptyProvenanceCounts(): ProvenanceCounts {
  return {
    [CheckSource.LIVE]: 0,
    [CheckSource.SIMULATED]: 0,
    [CheckSource.UNKNOWN]: 0,
  };
}

export function normalizeProvenanceCounts(rows: readonly RawProvenanceCountRow[]): ProvenanceCounts {
  const counts = emptyProvenanceCounts();
  for (const row of rows) {
    if (
      row.source !== CheckSource.LIVE &&
      row.source !== CheckSource.SIMULATED &&
      row.source !== CheckSource.UNKNOWN
    ) {
      throw new RangeError(`Unsupported provenance source: ${String(row.source)}`);
    }
    assertNonNegativeSafeInt(row.count, "provenance count");
    const next = counts[row.source] + row.count;
    assertNonNegativeSafeInt(next, "accumulated provenance count");
    counts[row.source] = next;
  }
  return counts;
}

/** Allowlists known Day 07 diagnostic codes; masks any unrecognized legacy text. */
export function sanitizeErrorCode(raw: string | null | undefined): SafeCheckErrorCode | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return ALLOWED_DIAGNOSTIC_CODES.has(raw) ? (raw as SafeCheckErrorCode) : "LEGACY_ERROR";
}

export function roundTo(value: number | null | undefined, decimals: number): number | null {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 4) {
    throw new RangeError("decimals must be an integer between 0 and 4");
  }
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  const factor = 10 ** decimals;
  // Bias by one machine epsilon to avoid binary artifacts such as 1.005 * 100 -> 100.499999...
  const rounded = Math.round((value + Number.EPSILON * Math.sign(value)) * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

export function computeObservedSuccessRate(upChecks: number, totalChecks: number): number | null {
  assertNonNegativeSafeInt(upChecks, "upChecks");
  assertNonNegativeSafeInt(totalChecks, "totalChecks");
  if (upChecks > totalChecks) {
    throw new RangeError("upChecks cannot exceed totalChecks");
  }
  if (totalChecks === 0) {
    return null;
  }
  return roundTo((upChecks / totalChecks) * 100, 2);
}

export function computeOffset(page: number, limit: number, maxOffset: number): number {
  assertPositiveSafeInt(page, "page");
  assertPositiveSafeInt(limit, "limit");
  assertNonNegativeSafeInt(maxOffset, "maxOffset");
  const offset = (page - 1) * limit;
  if (!Number.isSafeInteger(offset) || offset > maxOffset) {
    throw new RangeError(`Pagination offset must not exceed ${maxOffset}`);
  }
  return offset;
}

export function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  assertPositiveSafeInt(page, "page");
  assertPositiveSafeInt(limit, "limit");
  assertNonNegativeSafeInt(total, "total");
  return {
    page,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}

export function buildLatencySummary(raw: RawLatencyStats, totalChecks: number): LatencySummary {
  assertNonNegativeSafeInt(totalChecks, "totalChecks");
  assertNonNegativeSafeInt(raw.sampleCount, "sampleCount");
  if (raw.sampleCount > totalChecks) {
    throw new RangeError("sampleCount cannot exceed totalChecks");
  }
  const excludedCount = totalChecks - raw.sampleCount;
  if (raw.sampleCount === 0) {
    return {
      sampleCount: 0,
      excludedCount,
      isLowSample: false,
      avgMs: null,
      minMs: null,
      maxMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
    };
  }
  return {
    sampleCount: raw.sampleCount,
    excludedCount,
    isLowSample: raw.sampleCount < SMALL_SAMPLE_THRESHOLD,
    avgMs: roundTo(raw.avgMs, 1),
    minMs: roundTo(raw.minMs, 0),
    maxMs: roundTo(raw.maxMs, 0),
    p50Ms: roundTo(raw.p50Ms, 1),
    p95Ms: roundTo(raw.p95Ms, 1),
    p99Ms: roundTo(raw.p99Ms, 1),
  };
}

export function buildAnalyticsSummary(raw: RawSummaryStats): AnalyticsSummary {
  assertCheckCounts(raw.totalChecks, raw.upChecks, raw.downChecks);
  return {
    totalChecks: raw.totalChecks,
    upChecks: raw.upChecks,
    downChecks: raw.downChecks,
    observedSuccessRate: computeObservedSuccessRate(raw.upChecks, raw.totalChecks),
    latency: buildLatencySummary(raw, raw.totalChecks),
  };
}

export function buildSeries(
  window: AnalyticsBucketWindow,
  rows: readonly RawSeriesBucketRow[]
): AnalyticsSeriesPoint[] {
  const startMs = Date.parse(window.start);
  if (!Number.isFinite(startMs)) {
    throw new RangeError("window.start must be a valid ISO timestamp");
  }
  assertPositiveSafeInt(window.bucketCount, "bucketCount");
  assertPositiveSafeInt(window.bucketSeconds, "bucketSeconds");

  const points: AnalyticsSeriesPoint[] = Array.from({ length: window.bucketCount }, (_, index) => ({
    bucketStart: new Date(startMs + index * window.bucketSeconds * 1000).toISOString(),
    totalChecks: 0,
    upChecks: 0,
    downChecks: 0,
    observedSuccessRate: null,
    avgResponseTimeMs: null,
    p95ResponseTimeMs: null,
    latencySampleCount: 0,
  }));

  const seen = new Set<number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.bucketIndex) || row.bucketIndex < 0 || row.bucketIndex >= window.bucketCount) {
      throw new RangeError(`bucketIndex ${String(row.bucketIndex)} is out of bounds`);
    }
    if (seen.has(row.bucketIndex)) {
      throw new RangeError(`Duplicate bucketIndex: ${row.bucketIndex}`);
    }
    seen.add(row.bucketIndex);
    assertCheckCounts(row.totalChecks, row.upChecks, row.downChecks);
    assertNonNegativeSafeInt(row.latencySampleCount, "latencySampleCount");
    if (row.latencySampleCount > row.totalChecks) {
      throw new RangeError("latencySampleCount cannot exceed bucket totalChecks");
    }

    const point = points[row.bucketIndex];
    point.totalChecks = row.totalChecks;
    point.upChecks = row.upChecks;
    point.downChecks = row.downChecks;
    point.observedSuccessRate = computeObservedSuccessRate(row.upChecks, row.totalChecks);
    point.latencySampleCount = row.latencySampleCount;
    point.avgResponseTimeMs = row.latencySampleCount > 0 ? roundTo(row.avgResponseTimeMs, 1) : null;
    point.p95ResponseTimeMs = row.latencySampleCount > 0 ? roundTo(row.p95ResponseTimeMs, 1) : null;
  }

  return points;
}
