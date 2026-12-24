import { CheckSource, Prisma } from "@prisma/client";

import { database } from "../config/database";
import { monitorChanges } from "../monitoring/monitor-changes";
import { boundedTransaction, monitorReadFence } from "../monitoring/monitor-transaction";
import type {
  AnalyticsBucketWindow,
  AnalyticsMonitorProjection,
  AnalyticsOverviewData,
  AnalyticsOverviewMonitorRow,
  AnalyticsProvenance,
  AnalyticsTimeWindow,
  MonitorAnalyticsData,
  MonitorCheckHistoryItem,
  PaginationMeta,
  ProvenanceCounts,
} from "./analytics.contracts";
import {
  CHECK_HISTORY_PAGINATION,
  OVERVIEW_PAGINATION,
} from "./analytics.contracts";
import {
  buildAnalyticsSummary,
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
} from "./analytics-math";
import type { RawSeriesBucketRow } from "./analytics-math";
import type {
  AnalyticsOverviewQuery,
  MonitorAnalyticsQuery,
  MonitorChecksQuery,
} from "../validators/analytics.validator";

const MAX_INDEX_FILTER_MONITORS = 100;

const monitorProjectionSelect = {
  id: true,
  name: true,
  method: true,
  isActive: true,
  status: true,
  statusSource: true,
} satisfies Prisma.MonitorSelect;

interface SummaryAndProvenanceRow {
  liveCount: number;
  simulatedCount: number;
  unknownCount: number;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  sampleCount: number;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

interface OverviewMonitorStatsRow {
  monitorId: string;
  liveCount: number;
  simulatedCount: number;
  unknownCount: number;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  latencySampleCount: number;
  avgResponseTimeMs: number | null;
  p95ResponseTimeMs: number | null;
}

interface MonitorCountsRow {
  total: number;
  active: number;
}

// `monitor_checks."checkedAt"` is TIMESTAMP(3) without time zone (UTC via Prisma).
// Converting through `timestamptz AT TIME ZONE 'UTC'` keeps comparisons invariant to DB TimeZone.
function utcTimestamp(date: Date): Prisma.Sql {
  return Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}

function toProvenanceCounts(row: Pick<SummaryAndProvenanceRow, "liveCount" | "simulatedCount" | "unknownCount">): ProvenanceCounts {
  return normalizeProvenanceCounts([
    { source: CheckSource.LIVE, count: row.liveCount },
    { source: CheckSource.SIMULATED, count: row.simulatedCount },
    { source: CheckSource.UNKNOWN, count: row.unknownCount },
  ]);
}

function toTimeWindow(window: AnalyticsBucketWindow): AnalyticsTimeWindow {
  return {
    range: window.range,
    start: window.start,
    end: window.end,
    boundary: window.boundary,
  };
}

// Narrow directly on `c."monitorId"` so PostgreSQL uses `monitor_checks_monitorId_checkedAt_idx`
// on multi-tenant tables. Always paired with the `monitors.userId` ownership join.
function buildMonitorFilter(monitorIds?: readonly string[]): Prisma.Sql {
  if (!monitorIds || monitorIds.length === 0) {
    return Prisma.empty;
  }
  if (monitorIds.length === 1) {
    return Prisma.sql`AND c."monitorId" = ${monitorIds[0]}::uuid AND m.id = ${monitorIds[0]}::uuid`;
  }
  return Prisma.sql`AND c."monitorId" = ANY(${monitorIds}::uuid[])`;
}

async function querySummaryAndProvenance(
  tx: Prisma.TransactionClient,
  userId: string,
  source: CheckSource,
  startUtc: Prisma.Sql,
  endUtc: Prisma.Sql,
  monitorIds?: readonly string[],
): Promise<{ summary: ReturnType<typeof buildAnalyticsSummary>; provenanceCounts: ProvenanceCounts }> {
  const monitorFilter = buildMonitorFilter(monitorIds);
  const rows = await tx.$queryRaw<SummaryAndProvenanceRow[]>(Prisma.sql`
    SELECT
      COUNT(*) FILTER (WHERE c.source = 'LIVE'::"CheckSource")::int AS "liveCount",
      COUNT(*) FILTER (WHERE c.source = 'SIMULATED'::"CheckSource")::int AS "simulatedCount",
      COUNT(*) FILTER (WHERE c.source = 'UNKNOWN'::"CheckSource")::int AS "unknownCount",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource")::int AS "totalChecks",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource" AND c.status = 'UP'::"CheckStatus")::int AS "upChecks",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource" AND c.status = 'DOWN'::"CheckStatus")::int AS "downChecks",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::int AS "sampleCount",
      AVG(c."responseTime") FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "avgMs",
      MIN(c."responseTime") FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::int AS "minMs",
      MAX(c."responseTime") FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::int AS "maxMs",
      percentile_cont(0.50) WITHIN GROUP (ORDER BY c."responseTime")
        FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "p50Ms",
      percentile_cont(0.95) WITHIN GROUP (ORDER BY c."responseTime")
        FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "p95Ms",
      percentile_cont(0.99) WITHIN GROUP (ORDER BY c."responseTime")
        FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "p99Ms"
    FROM monitor_checks c
    JOIN monitors m ON m.id = c."monitorId"
    WHERE m."userId" = ${userId}::uuid
      ${monitorFilter}
      AND c."checkedAt" >= ${startUtc}
      AND c."checkedAt" < ${endUtc}
  `);

  const row = rows[0];
  if (!row) {
    return {
      summary: buildAnalyticsSummary({
        totalChecks: 0,
        upChecks: 0,
        downChecks: 0,
        sampleCount: 0,
        avgMs: null,
        minMs: null,
        maxMs: null,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
      }),
      provenanceCounts: emptyProvenanceCounts(),
    };
  }

  return {
    summary: buildAnalyticsSummary(row),
    provenanceCounts: toProvenanceCounts(row),
  };
}

async function querySeriesBuckets(
  tx: Prisma.TransactionClient,
  userId: string,
  source: CheckSource,
  window: AnalyticsBucketWindow,
  startUtc: Prisma.Sql,
  endUtc: Prisma.Sql,
  monitorIds?: readonly string[],
) {
  const monitorFilter = buildMonitorFilter(monitorIds);
  const rows = await tx.$queryRaw<RawSeriesBucketRow[]>(Prisma.sql`
    SELECT
      FLOOR(EXTRACT(EPOCH FROM (c."checkedAt" - ${startUtc})) / ${window.bucketSeconds})::int AS "bucketIndex",
      COUNT(*)::int AS "totalChecks",
      COUNT(*) FILTER (WHERE c.status = 'UP'::"CheckStatus")::int AS "upChecks",
      COUNT(*) FILTER (WHERE c.status = 'DOWN'::"CheckStatus")::int AS "downChecks",
      COUNT(*) FILTER (WHERE c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::int AS "latencySampleCount",
      AVG(c."responseTime") FILTER (WHERE c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "avgResponseTimeMs",
      percentile_cont(0.95) WITHIN GROUP (ORDER BY c."responseTime")
        FILTER (WHERE c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "p95ResponseTimeMs"
    FROM monitor_checks c
    JOIN monitors m ON m.id = c."monitorId"
    WHERE m."userId" = ${userId}::uuid
      ${monitorFilter}
      AND c.source = ${source}::"CheckSource"
      AND c."checkedAt" >= ${startUtc}
      AND c."checkedAt" < ${endUtc}
    GROUP BY 1
    ORDER BY 1 ASC
  `);

  return buildSeries(window, rows);
}

async function queryOverviewMonitorStats(
  tx: Prisma.TransactionClient,
  userId: string,
  monitorIds: readonly string[],
  source: CheckSource,
  startUtc: Prisma.Sql,
  endUtc: Prisma.Sql,
): Promise<Map<string, OverviewMonitorStatsRow>> {
  const rows = await tx.$queryRaw<OverviewMonitorStatsRow[]>(Prisma.sql`
    SELECT
      c."monitorId"::text AS "monitorId",
      COUNT(*) FILTER (WHERE c.source = 'LIVE'::"CheckSource")::int AS "liveCount",
      COUNT(*) FILTER (WHERE c.source = 'SIMULATED'::"CheckSource")::int AS "simulatedCount",
      COUNT(*) FILTER (WHERE c.source = 'UNKNOWN'::"CheckSource")::int AS "unknownCount",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource")::int AS "totalChecks",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource" AND c.status = 'UP'::"CheckStatus")::int AS "upChecks",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource" AND c.status = 'DOWN'::"CheckStatus")::int AS "downChecks",
      COUNT(*) FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::int AS "latencySampleCount",
      AVG(c."responseTime") FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "avgResponseTimeMs",
      percentile_cont(0.95) WITHIN GROUP (ORDER BY c."responseTime")
        FILTER (WHERE c.source = ${source}::"CheckSource" AND c."responseTime" IS NOT NULL AND c."responseTime" >= 0)::float8 AS "p95ResponseTimeMs"
    FROM monitor_checks c
    JOIN monitors m ON m.id = c."monitorId"
    WHERE m."userId" = ${userId}::uuid
      AND c."monitorId" = ANY(${monitorIds}::uuid[])
      AND c."checkedAt" >= ${startUtc}
      AND c."checkedAt" < ${endUtc}
    GROUP BY c."monitorId"
  `);

  return new Map(rows.map((row) => [row.monitorId, row]));
}

export async function getMonitorChecks(
  userId: string,
  id: string,
  query: MonitorChecksQuery,
  now: Date = new Date(),
): Promise<{
  checks: MonitorCheckHistoryItem[];
  meta: {
    monitor: AnalyticsMonitorProjection;
    window: AnalyticsTimeWindow;
    provenance: AnalyticsProvenance;
  };
  pagination: PaginationMeta;
}> {
  const key = id.toLowerCase();
  const offset = computeOffset(query.page, query.limit, CHECK_HISTORY_PAGINATION.maxOffset);
  const { window, startDate, endDate } = resolveTimeWindow(query.range, now);

  await monitorChanges.settleRead(userId, key);
  const whereMonitor = { id: key, userId };

  return boundedTransaction(database, async (tx) => {
    await tx.monitor.findUniqueOrThrow({ where: whereMonitor, select: { id: true } });
    await monitorReadFence(tx, userId, key);
    monitorChanges.assertReadable(userId, key);
    const monitor = await tx.monitor.findUniqueOrThrow({
      where: whereMonitor,
      select: monitorProjectionSelect,
    });

    const where: Prisma.MonitorCheckWhereInput = {
      monitorId: key,
      monitor: { userId },
      source: query.source,
      status: query.status,
      checkedAt: { gte: startDate, lt: endDate },
    };

    const total = await tx.monitorCheck.count({ where });
    const pagination = buildPaginationMeta(query.page, query.limit, total);
    const rows = query.page <= pagination.totalPages
      ? await tx.monitorCheck.findMany({
          where,
          select: {
            id: true,
            monitorId: true,
            status: true,
            source: true,
            statusCode: true,
            responseTime: true,
            errorMessage: true,
            checkedAt: true,
          },
          orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
          skip: offset,
          take: query.limit,
        })
      : [];

    const checks: MonitorCheckHistoryItem[] = rows.map((row) => ({
      id: row.id,
      monitorId: row.monitorId,
      status: row.status,
      source: row.source,
      statusCode: row.statusCode,
      responseTime: row.responseTime,
      errorCode: sanitizeErrorCode(row.errorMessage),
      checkedAt: row.checkedAt.toISOString(),
    }));

    return {
      checks,
      meta: {
        monitor,
        window: toTimeWindow(window),
        provenance: buildProvenanceMetadata(query.source),
      },
      pagination,
    };
  }, Prisma.TransactionIsolationLevel.RepeatableRead);
}

export async function getMonitorAnalytics(
  userId: string,
  id: string,
  query: MonitorAnalyticsQuery,
  now: Date = new Date(),
): Promise<MonitorAnalyticsData> {
  const key = id.toLowerCase();
  const { window, startDate, endDate } = resolveTimeWindow(query.range, now);
  const startUtc = utcTimestamp(startDate);
  const endUtc = utcTimestamp(endDate);

  await monitorChanges.settleRead(userId, key);
  const whereMonitor = { id: key, userId };

  return boundedTransaction(database, async (tx) => {
    await tx.monitor.findUniqueOrThrow({ where: whereMonitor, select: { id: true } });
    await monitorReadFence(tx, userId, key);
    monitorChanges.assertReadable(userId, key);
    const monitor = await tx.monitor.findUniqueOrThrow({
      where: whereMonitor,
      select: monitorProjectionSelect,
    });

    const { summary, provenanceCounts } = await querySummaryAndProvenance(
      tx, userId, query.source, startUtc, endUtc, [key],
    );
    const series = summary.totalChecks > 0
      ? await querySeriesBuckets(tx, userId, query.source, window, startUtc, endUtc, [key])
      : buildSeries(window, []);

    return {
      monitor,
      window,
      provenance: buildProvenanceMetadata(query.source),
      basis: buildMeasurementBasis(),
      hasData: summary.totalChecks > 0,
      summary,
      provenanceCounts,
      series,
    };
  }, Prisma.TransactionIsolationLevel.RepeatableRead);
}

export async function getAnalyticsOverview(
  userId: string,
  query: AnalyticsOverviewQuery,
  now: Date = new Date(),
): Promise<AnalyticsOverviewData> {
  const offset = computeOffset(query.page, query.limit, OVERVIEW_PAGINATION.maxOffset);
  const { window, startDate, endDate } = resolveTimeWindow(query.range, now);
  const startUtc = utcTimestamp(startDate);
  const endUtc = utcTimestamp(endDate);

  await monitorChanges.settleRead(userId);

  return boundedTransaction(database, async (tx) => {
    // Take the owner fence before reading counts, aggregates, and paginated rows so all share one snapshot.
    await monitorReadFence(tx, userId);
    monitorChanges.assertReadable(userId);

    const [countsRow] = await tx.$queryRaw<MonitorCountsRow[]>(Prisma.sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE "isActive")::int AS active
      FROM monitors
      WHERE "userId" = ${userId}::uuid
    `);
    const total = countsRow?.total ?? 0;
    const active = countsRow?.active ?? 0;
    const monitorCounts = { total, active, disabled: total - active };
    const pagination = buildPaginationMeta(query.page, query.limit, total);

    if (total === 0) {
      return {
        window,
        provenance: buildProvenanceMetadata(query.source),
        basis: buildMeasurementBasis(),
        hasData: false,
        monitorCounts,
        summary: buildAnalyticsSummary({
          totalChecks: 0,
          upChecks: 0,
          downChecks: 0,
          sampleCount: 0,
          avgMs: null,
          minMs: null,
          maxMs: null,
          p50Ms: null,
          p95Ms: null,
          p99Ms: null,
        }),
        provenanceCounts: emptyProvenanceCounts(),
        series: buildSeries(window, []),
        monitors: [],
        pagination,
      };
    }

    const pageMonitors = query.page <= pagination.totalPages
      ? await tx.monitor.findMany({
          where: { userId },
          select: monitorProjectionSelect,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: offset,
          take: query.limit,
        })
      : [];

    // Reuse owned monitor IDs directly when the page covers all monitors; otherwise fetch IDs up to the bound.
    const filterMonitorIds = total <= MAX_INDEX_FILTER_MONITORS
      ? (pageMonitors.length === total
          ? pageMonitors.map((monitor) => monitor.id)
          : (await tx.monitor.findMany({ where: { userId }, select: { id: true } })).map((row) => row.id))
      : undefined;

    const { summary, provenanceCounts } = await querySummaryAndProvenance(
      tx, userId, query.source, startUtc, endUtc, filterMonitorIds,
    );
    const series = summary.totalChecks > 0
      ? await querySeriesBuckets(tx, userId, query.source, window, startUtc, endUtc, filterMonitorIds)
      : buildSeries(window, []);

    const statsByMonitor = pageMonitors.length > 0
      ? await queryOverviewMonitorStats(
          tx, userId, pageMonitors.map((monitor) => monitor.id), query.source, startUtc, endUtc,
        )
      : new Map<string, OverviewMonitorStatsRow>();

    const monitors: AnalyticsOverviewMonitorRow[] = pageMonitors.map((monitor) => {
      const stats = statsByMonitor.get(monitor.id);
      if (!stats) {
        return {
          ...monitor,
          totalChecks: 0,
          upChecks: 0,
          downChecks: 0,
          observedSuccessRate: null,
          avgResponseTimeMs: null,
          p95ResponseTimeMs: null,
          provenanceCounts: emptyProvenanceCounts(),
        };
      }
      return {
        ...monitor,
        totalChecks: stats.totalChecks,
        upChecks: stats.upChecks,
        downChecks: stats.downChecks,
        observedSuccessRate: computeObservedSuccessRate(stats.upChecks, stats.totalChecks),
        avgResponseTimeMs: stats.latencySampleCount > 0 ? roundTo(stats.avgResponseTimeMs, 1) : null,
        p95ResponseTimeMs: stats.latencySampleCount > 0 ? roundTo(stats.p95ResponseTimeMs, 1) : null,
        provenanceCounts: toProvenanceCounts(stats),
      };
    });

    return {
      window,
      provenance: buildProvenanceMetadata(query.source),
      basis: buildMeasurementBasis(),
      hasData: summary.totalChecks > 0,
      monitorCounts,
      summary,
      provenanceCounts,
      series,
      monitors,
      pagination,
    };
  }, Prisma.TransactionIsolationLevel.RepeatableRead);
}
