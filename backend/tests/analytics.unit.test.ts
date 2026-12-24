import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { CheckSource, CheckStatus } from "@prisma/client";

import {
  CHECK_HISTORY_PAGINATION,
  OVERVIEW_PAGINATION,
  SMALL_SAMPLE_THRESHOLD,
} from "../src/services/analytics.contracts";
import {
  ANALYTICS_RANGE_DEFINITIONS,
  buildAnalyticsSummary,
  buildLatencySummary,
  buildMeasurementBasis,
  buildPaginationMeta,
  buildProvenanceMetadata,
  buildSeries,
  computeObservedSuccessRate,
  computeOffset,
  emptyProvenanceCounts,
  normalizeProvenanceCounts,
  resolveTimeWindow,
  roundTo,
  sanitizeErrorCode,
} from "../src/services/analytics-math";
import {
  analyticsOverviewQuerySchema,
  monitorAnalyticsQuerySchema,
  monitorChecksQuerySchema,
  monitorParamsSchema,
} from "../src/validators/analytics.validator";

test("analytics query schemas default strictly to 24h and LIVE-recorded rows", () => {
  assert.deepEqual(monitorAnalyticsQuerySchema.parse({}), {
    range: "24h",
    source: CheckSource.LIVE,
  });

  assert.deepEqual(monitorChecksQuerySchema.parse({}), {
    range: "24h",
    source: CheckSource.LIVE,
    page: CHECK_HISTORY_PAGINATION.defaultPage,
    limit: CHECK_HISTORY_PAGINATION.defaultLimit,
  });

  assert.deepEqual(analyticsOverviewQuerySchema.parse({}), {
    range: "24h",
    source: CheckSource.LIVE,
    page: OVERVIEW_PAGINATION.defaultPage,
    limit: OVERVIEW_PAGINATION.defaultLimit,
  });
});

test("analytics query schemas accept valid explicit filters and maximum allowed offsets", () => {
  assert.deepEqual(
    monitorChecksQuerySchema.parse({
      range: "30d",
      source: "SIMULATED",
      status: CheckStatus.DOWN,
      page: "101",
      limit: "100",
    }),
    {
      range: "30d",
      source: CheckSource.SIMULATED,
      status: CheckStatus.DOWN,
      page: 101,
      limit: 100,
    }
  );

  assert.deepEqual(
    monitorChecksQuerySchema.parse({
      range: "7d",
      source: "UNKNOWN",
      page: "500",
      limit: "20",
    }),
    {
      range: "7d",
      source: CheckSource.UNKNOWN,
      page: 500,
      limit: 20,
    }
  );

  assert.deepEqual(
    analyticsOverviewQuerySchema.parse({
      range: "7d",
      source: "LIVE",
      page: "21",
      limit: "50",
    }),
    {
      range: "7d",
      source: CheckSource.LIVE,
      page: 21,
      limit: 50,
    }
  );

  assert.deepEqual(
    analyticsOverviewQuerySchema.parse({
      page: "101",
      limit: "10",
    }),
    {
      range: "24h",
      source: CheckSource.LIVE,
      page: 101,
      limit: 10,
    }
  );
});

test("analytics query schemas reject unbounded offsets, malformed integers, mixed sources, arrays, and unknown keys", () => {
  const invalidChecksInputs: Record<string, unknown>[] = [
    { page: "102", limit: "100" }, // offset 10,100 > 10,000
    { page: "501", limit: "1" },
    { page: "1", limit: "101" },
    { page: "0" },
    { page: "01" },
    { page: "+1" },
    { page: "-1" },
    { page: "1.5" },
    { page: "1e2" },
    { page: " 1" },
    { page: "1 " },
    { page: "" },
    { page: "99999999999999999999" },
    { page: ["1", "2"] },
    { limit: "0" },
    { limit: "05" },
    { limit: ["10", "20"] },
    { source: "ALL" },
    { source: "live" },
    { source: "REAL" },
    { source: "" },
    { source: ["LIVE", "SIMULATED"] },
    { range: "90d" },
    { range: "24H" },
    { range: "" },
    { range: ["24h", "7d"] },
    { status: "PENDING" },
    { status: "up" },
    { status: ["UP", "DOWN"] },
    { userId: randomUUID() },
    { ownerId: randomUUID() },
    { monitorId: randomUUID() },
    { isVerified: "true" },
  ];

  for (const input of invalidChecksInputs) {
    assert.equal(
      monitorChecksQuerySchema.safeParse(input).success,
      false,
      `Expected monitorChecksQuerySchema to reject ${JSON.stringify(input)}`
    );
  }

  const invalidOverviewInputs: Record<string, unknown>[] = [
    { page: "22", limit: "50" }, // offset 1,050 > 1,000
    { page: "102", limit: "1" },
    { page: "1", limit: "51" },
    { source: "ALL" },
    { status: "UP" }, // status filter is only valid on check history
    { userId: randomUUID() },
  ];

  for (const input of invalidOverviewInputs) {
    assert.equal(
      analyticsOverviewQuerySchema.safeParse(input).success,
      false,
      `Expected analyticsOverviewQuerySchema to reject ${JSON.stringify(input)}`
    );
  }

  assert.equal(monitorAnalyticsQuerySchema.safeParse({ page: "1" }).success, false);
  assert.equal(monitorAnalyticsQuerySchema.safeParse({ source: "ALL" }).success, false);
  assert.equal(monitorAnalyticsQuerySchema.safeParse({ range: "1y" }).success, false);
});

test("re-exported monitorParamsSchema validates UUID monitor identifiers", () => {
  const id = randomUUID();
  assert.deepEqual(monitorParamsSchema.parse({ id }), { id });
  assert.equal(monitorParamsSchema.safeParse({ id: "analytics" }).success, false);
  assert.equal(monitorParamsSchema.safeParse({ id: "not-a-uuid" }).success, false);
  assert.equal(monitorParamsSchema.safeParse({ id: "" }).success, false);
});

test("provenance and measurement contracts never expose misleading isVerified semantics", () => {
  for (const source of [CheckSource.LIVE, CheckSource.SIMULATED, CheckSource.UNKNOWN]) {
    const provenance = buildProvenanceMetadata(source);
    assert.equal(provenance.source, source);
    assert.equal(provenance.attestationStatus, "UNATTESTED");
    assert.equal("isVerified" in provenance, false);
    assert.equal("verified" in provenance, false);
    assert.equal(provenance.eligibleForLiveAnalytics, source === CheckSource.LIVE);
    assert.ok(provenance.disclaimer.length > 20);
  }

  assert.equal(buildProvenanceMetadata(CheckSource.LIVE).provenanceClass, "LIVE_RECORDED");
  assert.equal(buildProvenanceMetadata(CheckSource.SIMULATED).provenanceClass, "SIMULATED_FIXTURE");
  assert.equal(buildProvenanceMetadata(CheckSource.UNKNOWN).provenanceClass, "UNKNOWN_LEGACY");

  assert.deepEqual(buildMeasurementBasis(), {
    successRateBasis: "OBSERVED_CHECKS_ONLY",
    latencyPolicy: "MEASURED_RESPONSES_INCLUDING_HTTP_DOWN",
    smallSampleThreshold: SMALL_SAMPLE_THRESHOLD,
    includesHistoryAcrossConfigResets: true,
  });
});

test("resolveTimeWindow builds exact half-open UTC windows and aligned bucket invariants", () => {
  const now = new Date("2026-12-24T06:30:00.000Z");
  for (const range of ["24h", "7d", "30d"] as const) {
    const def = ANALYTICS_RANGE_DEFINITIONS[range];
    assert.equal(def.bucketSeconds * 1000 * def.bucketCount, def.durationMs);

    const { window, startDate, endDate } = resolveTimeWindow(range, now);
    assert.equal(window.range, range);
    assert.equal(window.boundary, "HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE");
    assert.equal(window.bucketSize, def.bucketSize);
    assert.equal(window.bucketSeconds, def.bucketSeconds);
    assert.equal(window.bucketCount, def.bucketCount);
    assert.equal(endDate.getTime() - startDate.getTime(), def.durationMs);
    assert.equal(window.start, startDate.toISOString());
    assert.equal(window.end, endDate.toISOString());

    // Mutating returned Date instances must not mutate the ISO snapshot fields.
    startDate.setUTCFullYear(2000);
    endDate.setUTCFullYear(2000);
    assert.equal(window.end, now.toISOString());
  }

  assert.throws(() => resolveTimeWindow("24h", new Date("invalid")), RangeError);
});

test("normalizeProvenanceCounts isolates raw counts and rejects invalid entries", () => {
  assert.deepEqual(emptyProvenanceCounts(), {
    LIVE: 0,
    SIMULATED: 0,
    UNKNOWN: 0,
  });

  assert.deepEqual(
    normalizeProvenanceCounts([
      { source: CheckSource.SIMULATED, count: 10 },
      { source: CheckSource.UNKNOWN, count: 3 },
      { source: CheckSource.SIMULATED, count: 2 },
    ]),
    {
      LIVE: 0,
      SIMULATED: 12,
      UNKNOWN: 3,
    }
  );

  assert.throws(
    () => normalizeProvenanceCounts([{ source: "ALL" as CheckSource, count: 1 }]),
    RangeError
  );
  assert.throws(
    () => normalizeProvenanceCounts([{ source: CheckSource.LIVE, count: -1 }]),
    RangeError
  );
  assert.throws(
    () => normalizeProvenanceCounts([{ source: CheckSource.LIVE, count: 1.5 }]),
    RangeError
  );
});

test("sanitizeErrorCode allowlists known diagnostic codes and masks legacy text", () => {
  assert.equal(sanitizeErrorCode(null), null);
  assert.equal(sanitizeErrorCode(undefined), null);
  assert.equal(sanitizeErrorCode("UNEXPECTED_STATUS"), "UNEXPECTED_STATUS");
  assert.equal(sanitizeErrorCode("REDIRECT_REFUSED"), "REDIRECT_REFUSED");
  assert.equal(sanitizeErrorCode("TIMEOUT"), "TIMEOUT");
  assert.equal(sanitizeErrorCode("NETWORK_FAILURE"), "NETWORK_FAILURE");

  // Unrecognized values—including URLs, secrets, stack traces, and empty strings—are masked.
  assert.equal(sanitizeErrorCode(""), "LEGACY_ERROR");
  assert.equal(sanitizeErrorCode("connect ECONNREFUSED https://secret.internal/api?key=abc"), "LEGACY_ERROR");
  assert.equal(sanitizeErrorCode("LEGACY_ERROR"), "LEGACY_ERROR");
  assert.equal(sanitizeErrorCode("timeout"), "LEGACY_ERROR");
});

test("rounding, observed success rate, offset, and pagination metadata enforce invariants", () => {
  assert.equal(roundTo(null, 1), null);
  assert.equal(roundTo(undefined, 1), null);
  assert.equal(roundTo(Number.NaN, 1), null);
  assert.equal(roundTo(Number.POSITIVE_INFINITY, 1), null);
  assert.equal(roundTo(-0, 2), 0);
  assert.equal(Object.is(roundTo(-0, 2), 0), true);
  assert.equal(roundTo(1.005, 2), 1.01);
  assert.equal(roundTo(123.456, 1), 123.5);
  assert.equal(roundTo(123.6, 0), 124);
  assert.throws(() => roundTo(1, 5), RangeError);

  assert.equal(computeObservedSuccessRate(0, 0), null);
  assert.equal(computeObservedSuccessRate(0, 10), 0);
  assert.equal(computeObservedSuccessRate(10, 10), 100);
  assert.equal(computeObservedSuccessRate(2, 3), 66.67);
  assert.equal(computeObservedSuccessRate(999, 1000), 99.9);
  assert.throws(() => computeObservedSuccessRate(5, 4), RangeError);
  assert.throws(() => computeObservedSuccessRate(-1, 4), RangeError);
  assert.throws(() => computeObservedSuccessRate(1, 1.5), RangeError);

  assert.equal(computeOffset(1, 20, 10_000), 0);
  assert.equal(computeOffset(101, 100, 10_000), 10_000);
  assert.throws(() => computeOffset(102, 100, 10_000), RangeError);
  assert.throws(() => computeOffset(0, 20, 10_000), RangeError);

  assert.deepEqual(buildPaginationMeta(1, 20, 0), {
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
  });
  assert.deepEqual(buildPaginationMeta(2, 20, 41), {
    page: 2,
    limit: 20,
    total: 41,
    totalPages: 3,
  });
  assert.throws(() => buildPaginationMeta(1, 20, -1), RangeError);
});

test("buildLatencySummary and buildAnalyticsSummary handle empty, low-sample, and excluded checks", () => {
  assert.deepEqual(
    buildLatencySummary(
      { sampleCount: 0, avgMs: 100, minMs: 100, maxMs: 100, p50Ms: 100, p95Ms: 100, p99Ms: 100 },
      4
    ),
    {
      sampleCount: 0,
      excludedCount: 4,
      isLowSample: false,
      avgMs: null,
      minMs: null,
      maxMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
    }
  );

  assert.deepEqual(
    buildAnalyticsSummary({
      totalChecks: 10,
      upChecks: 8,
      downChecks: 2,
      sampleCount: 9,
      avgMs: 52.34,
      minMs: 10.2,
      maxMs: 99.8,
      p50Ms: 50,
      p95Ms: 95.46,
      p99Ms: 99.12,
    }),
    {
      totalChecks: 10,
      upChecks: 8,
      downChecks: 2,
      observedSuccessRate: 80,
      latency: {
        sampleCount: 9,
        excludedCount: 1,
        isLowSample: true,
        avgMs: 52.3,
        minMs: 10,
        maxMs: 100,
        p50Ms: 50,
        p95Ms: 95.5,
        p99Ms: 99.1,
      },
    }
  );

  const twentySamples = buildLatencySummary(
    { sampleCount: 20, avgMs: 25, minMs: 10, maxMs: 50, p50Ms: 24, p95Ms: 48, p99Ms: 49 },
    20
  );
  assert.equal(twentySamples.isLowSample, false);
  assert.equal(twentySamples.excludedCount, 0);

  assert.throws(
    () =>
      buildAnalyticsSummary({
        totalChecks: 5,
        upChecks: 3,
        downChecks: 1,
        sampleCount: 4,
        avgMs: 10,
        minMs: 10,
        maxMs: 10,
        p50Ms: 10,
        p95Ms: 10,
        p99Ms: 10,
      }),
    RangeError
  );
  assert.throws(
    () =>
      buildLatencySummary(
        { sampleCount: 6, avgMs: 10, minMs: 10, maxMs: 10, p50Ms: 10, p95Ms: 10, p99Ms: 10 },
        5
      ),
    RangeError
  );
});

test("buildSeries preserves gaps as nulls and validates bucket invariants", () => {
  const { window } = resolveTimeWindow("24h", new Date("2026-12-24T06:00:00.000Z"));
  const series = buildSeries(window, [
    {
      bucketIndex: 0,
      totalChecks: 4,
      upChecks: 3,
      downChecks: 1,
      latencySampleCount: 3,
      avgResponseTimeMs: 42.36,
      p95ResponseTimeMs: 88.24,
    },
    {
      bucketIndex: 23,
      totalChecks: 2,
      upChecks: 0,
      downChecks: 2,
      latencySampleCount: 0, // e.g., timeouts only
      avgResponseTimeMs: 10,
      p95ResponseTimeMs: 10,
    },
  ]);

  assert.equal(series.length, 24);
  assert.equal(series[0].bucketStart, "2026-12-23T06:00:00.000Z");
  assert.deepEqual(series[0], {
    bucketStart: "2026-12-23T06:00:00.000Z",
    totalChecks: 4,
    upChecks: 3,
    downChecks: 1,
    observedSuccessRate: 75,
    avgResponseTimeMs: 42.4,
    p95ResponseTimeMs: 88.2,
    latencySampleCount: 3,
  });

  // Empty intermediate buckets must emit null rates and latencies (no fake 0 ms).
  assert.deepEqual(series[1], {
    bucketStart: "2026-12-23T07:00:00.000Z",
    totalChecks: 0,
    upChecks: 0,
    downChecks: 0,
    observedSuccessRate: null,
    avgResponseTimeMs: null,
    p95ResponseTimeMs: null,
    latencySampleCount: 0,
  });

  // Timeout-only bucket has 0% observed success rate and null latency metrics.
  assert.deepEqual(series[23], {
    bucketStart: "2026-12-24T05:00:00.000Z",
    totalChecks: 2,
    upChecks: 0,
    downChecks: 2,
    observedSuccessRate: 0,
    avgResponseTimeMs: null,
    p95ResponseTimeMs: null,
    latencySampleCount: 0,
  });

  assert.throws(
    () =>
      buildSeries(window, [
        {
          bucketIndex: 24,
          totalChecks: 1,
          upChecks: 1,
          downChecks: 0,
          latencySampleCount: 1,
          avgResponseTimeMs: 10,
          p95ResponseTimeMs: 10,
        },
      ]),
    RangeError
  );
  assert.throws(
    () =>
      buildSeries(window, [
        {
          bucketIndex: 1,
          totalChecks: 1,
          upChecks: 1,
          downChecks: 0,
          latencySampleCount: 1,
          avgResponseTimeMs: 10,
          p95ResponseTimeMs: 10,
        },
        {
          bucketIndex: 1,
          totalChecks: 1,
          upChecks: 1,
          downChecks: 0,
          latencySampleCount: 1,
          avgResponseTimeMs: 10,
          p95ResponseTimeMs: 10,
        },
      ]),
    RangeError
  );
  assert.throws(
    () =>
      buildSeries(window, [
        {
          bucketIndex: 2,
          totalChecks: 1,
          upChecks: 1,
          downChecks: 0,
          latencySampleCount: 2,
          avgResponseTimeMs: 10,
          p95ResponseTimeMs: 10,
        },
      ]),
    RangeError
  );
});
