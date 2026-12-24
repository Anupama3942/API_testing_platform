export interface PublicUser {
  id: string;
  name: string;
  email: string;
  createdAt: string;
}

export interface Credentials {
  email: string;
  password: string;
}

export interface Registration extends Credentials {
  name: string;
}

export interface LoginResult {
  accessToken: string;
  user: PublicUser;
}

export type CheckSource = "UNKNOWN" | "SIMULATED" | "LIVE";
export type CheckStatus = "UP" | "DOWN";
export type AnalyticsRange = "24h" | "7d" | "30d";
export type AnalyticsBucketSize = "1h" | "6h" | "1d";
export type SafeCheckErrorCode =
  | "UNEXPECTED_STATUS"
  | "REDIRECT_REFUSED"
  | "TIMEOUT"
  | "NETWORK_FAILURE"
  | "LEGACY_ERROR";
export type CheckProvenanceClass =
  | "LIVE_RECORDED"
  | "SIMULATED_FIXTURE"
  | "UNKNOWN_LEGACY";

export interface AnalyticsProvenance {
  source: CheckSource;
  provenanceClass: CheckProvenanceClass;
  eligibleForLiveAnalytics: boolean;
  attestationStatus: "UNATTESTED";
  disclaimer: string;
}

export interface AnalyticsMeasurementBasis {
  successRateBasis: "OBSERVED_CHECKS_ONLY";
  latencyPolicy: "MEASURED_RESPONSES_INCLUDING_HTTP_DOWN";
  smallSampleThreshold: number;
  includesHistoryAcrossConfigResets: boolean;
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

export interface AnalyticsMonitorProjection {
  id: string;
  name: string;
  method: "GET" | "HEAD";
  isActive: boolean;
  status: "UP" | "DOWN" | "PENDING";
  statusSource: CheckSource;
}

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

export interface MonitorChecksResult {
  rows: MonitorCheckHistoryItem[];
  meta: MonitorChecksMeta;
  pagination: PaginationMeta;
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

export interface AnalyticsOverviewData {
  window: AnalyticsBucketWindow;
  provenance: AnalyticsProvenance;
  basis: AnalyticsMeasurementBasis;
  hasData: boolean;
  monitorCounts: { total: number; active: number; disabled: number };
  summary: AnalyticsSummary;
  provenanceCounts: ProvenanceCounts;
  series: AnalyticsSeriesPoint[];
  monitors: AnalyticsOverviewMonitorRow[];
  pagination: PaginationMeta;
}

export interface AnalyticsOverviewQuery {
  range: AnalyticsRange;
  source: CheckSource;
  page: number;
  limit: number;
}

export interface MonitorAnalyticsQuery {
  range: AnalyticsRange;
  source: CheckSource;
}

export interface MonitorChecksQuery {
  range: AnalyticsRange;
  source: CheckSource;
  status?: CheckStatus;
  page: number;
  limit: number;
}

export interface MonitorRow {
  id: string;
  name: string;
  method: "GET" | "HEAD";
  status: "UP" | "DOWN" | "PENDING";
  statusSource: CheckSource;
  isActive: boolean;
}

export interface MonitorSummary {
  total: number;
  recent: MonitorRow[];
}

export interface MonitorFields {
  name: string;
  url: string;
  method: MonitorRow["method"];
  interval: number;
  timeout: number;
  expectedStatus: number;
  isActive: boolean;
}

export const monitorFieldNames = [
  "name", "url", "method", "interval", "timeout", "expectedStatus", "isActive",
] as const satisfies readonly (keyof MonitorFields)[];

export interface MonitorDetail extends MonitorFields {
  id: string;
  status: MonitorRow["status"];
  statusSource: CheckSource;
}

export interface MonitorQuery {
  page: number;
  limit: number;
  search?: string;
  status?: MonitorRow["status"];
  isActive?: boolean;
}

export interface MonitorList {
  rows: MonitorRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export interface PlatformHealth {
  status: "UP";
  service: string;
  version: string;
  timestamp: string;
}

export type DatabaseHealth = {
  status: "UP";
  connection: "CONNECTED";
  responseTime: number;
  unit: "ms";
  timestamp: string;
} | {
  status: "DOWN";
  connection: "DISCONNECTED";
  timestamp: string;
};

function invalid(): never {
  throw new Error("Invalid API response");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return invalid();
  return value;
}

function date(value: unknown): string {
  const result = text(value);
  if (!Number.isFinite(Date.parse(result))) return invalid();
  return result;
}

function success(value: unknown): Record<string, unknown> {
  const result = record(value);
  if (result.success !== true) return invalid();
  return result;
}

export function isMonitorId(value: string): boolean {
  return /^(?:[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(value);
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return invalid();
  return value;
}

function monitorRow(value: unknown): MonitorRow {
  const data = record(value);
  const { method, status, isActive } = data;
  if ((method !== "GET" && method !== "HEAD") ||
      (status !== "UP" && status !== "DOWN" && status !== "PENDING") ||
      typeof isActive !== "boolean") return invalid();
  const statusSource = data.statusSource === "SIMULATED" || data.statusSource === "LIVE" ? data.statusSource : "UNKNOWN";
  return { id: text(data.id), name: text(data.name), method, status, statusSource, isActive };
}

export function readMonitorDetail(value: unknown): MonitorDetail {
  const data = record(success(value).data);
  const row = monitorRow(data);
  if (!isMonitorId(row.id)) return invalid();
  return {
    ...row,
    url: text(data.url),
    interval: integer(data.interval, 60, 3600),
    timeout: integer(data.timeout, 1000, 30000),
    expectedStatus: integer(data.expectedStatus, 200, 599),
  };
}

export function readMonitorList(value: unknown): MonitorList {
  const result = success(value);
  const metadata = record(result.pagination);
  const page = integer(metadata.page, 1);
  const limit = integer(metadata.limit, 1, 100);
  const total = integer(metadata.total, 0);
  const totalPages = integer(metadata.totalPages, 0);
  if (!Array.isArray(result.data) || totalPages !== Math.ceil(total / limit) ||
      result.data.length !== (page > totalPages ? 0 : Math.min(limit, total - (page - 1) * limit))) return invalid();
  const rows = result.data.map(monitorRow);
  if (rows.some(({ id }) => !isMonitorId(id))) return invalid();
  return { rows, pagination: { page, limit, total, totalPages } };
}

export function monitorValidationFields(value: unknown): (keyof MonitorFields)[] {
  if (!value || typeof value !== "object" || !("errors" in value) || !Array.isArray(value.errors)) return [];
  return value.errors.flatMap((issue: unknown) => {
    if (!issue || typeof issue !== "object" || !("field" in issue) || typeof issue.field !== "string") return [];
    const field = monitorFieldNames.find((name) => name === issue.field);
    return field ? [field] : [];
  });
}

function user(value: unknown): PublicUser {
  const data = record(value);
  return {
    id: text(data.id),
    name: text(data.name),
    email: text(data.email),
    createdAt: date(data.createdAt),
  };
}

export function readProfile(value: unknown): PublicUser {
  return user(success(value).data);
}

export function readLogin(value: unknown): LoginResult {
  const data = record(success(value).data);
  if (data.tokenType !== "Bearer") return invalid();
  return { accessToken: text(data.accessToken), user: user(data.user) };
}

export function readMonitorSummary(value: unknown): MonitorSummary {
  const result = success(value);
  const { total } = record(result.pagination);
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
      !Array.isArray(result.data) || result.data.length > 5 || result.data.length > total ||
      (total > 0 && result.data.length === 0)) return invalid();

  return { total, recent: result.data.map(monitorRow) };
}

export function readPlatformHealth(value: unknown): PlatformHealth {
  const data = record(value);
  if (data.status !== "UP") return invalid();
  return {
    status: data.status,
    service: text(data.service),
    version: text(data.version),
    timestamp: date(data.timestamp),
  };
}

export function readDatabaseHealth(value: unknown, httpStatus: number): DatabaseHealth {
  const data = record(value);
  const timestamp = date(data.timestamp);
  if (httpStatus === 503 && data.status === "DOWN" && data.connection === "DISCONNECTED") {
    return { status: "DOWN", connection: "DISCONNECTED", timestamp };
  }
  if (httpStatus === 200 && data.status === "UP" && data.connection === "CONNECTED" &&
      typeof data.responseTime === "number" && Number.isFinite(data.responseTime) &&
      data.responseTime >= 0 && data.unit === "ms") {
    return {
      status: "UP", connection: "CONNECTED", responseTime: data.responseTime, unit: "ms", timestamp,
    };
  }
  return invalid();
}

const provenanceClassBySource: Readonly<Record<CheckSource, CheckProvenanceClass>> = {
  LIVE: "LIVE_RECORDED",
  SIMULATED: "SIMULATED_FIXTURE",
  UNKNOWN: "UNKNOWN_LEGACY",
};

const safeErrorCodes = new Set<string>([
  "UNEXPECTED_STATUS", "REDIRECT_REFUSED", "TIMEOUT", "NETWORK_FAILURE", "LEGACY_ERROR",
]);

function strictCheckSource(value: unknown): CheckSource {
  if (value === "LIVE" || value === "SIMULATED" || value === "UNKNOWN") return value;
  return invalid();
}

function analyticsRange(value: unknown): AnalyticsRange {
  if (value === "24h" || value === "7d" || value === "30d") return value;
  return invalid();
}

function bucketSize(value: unknown): AnalyticsBucketSize {
  if (value === "1h" || value === "6h" || value === "1d") return value;
  return invalid();
}

function nullableNonNegativeNumber(value: unknown, max = Number.MAX_VALUE): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) return invalid();
  return value;
}

function nullableInteger(value: unknown, min: number, max: number): number | null {
  if (value === null) return null;
  return integer(value, min, max);
}

function readProvenance(value: unknown): AnalyticsProvenance {
  const data = record(value);
  const source = strictCheckSource(data.source);
  if (data.provenanceClass !== provenanceClassBySource[source] ||
      data.eligibleForLiveAnalytics !== (source === "LIVE") ||
      data.attestationStatus !== "UNATTESTED") {
    return invalid();
  }
  return {
    source,
    provenanceClass: provenanceClassBySource[source],
    eligibleForLiveAnalytics: data.eligibleForLiveAnalytics,
    attestationStatus: "UNATTESTED",
    disclaimer: text(data.disclaimer),
  };
}

function readMeasurementBasis(value: unknown): AnalyticsMeasurementBasis {
  const data = record(value);
  if (data.successRateBasis !== "OBSERVED_CHECKS_ONLY" ||
      data.latencyPolicy !== "MEASURED_RESPONSES_INCLUDING_HTTP_DOWN" ||
      typeof data.includesHistoryAcrossConfigResets !== "boolean") {
    return invalid();
  }
  return {
    successRateBasis: data.successRateBasis,
    latencyPolicy: data.latencyPolicy,
    smallSampleThreshold: integer(data.smallSampleThreshold, 1, 1000),
    includesHistoryAcrossConfigResets: data.includesHistoryAcrossConfigResets,
  };
}

function readTimeWindow(value: unknown): AnalyticsTimeWindow {
  const data = record(value);
  const start = date(data.start);
  const end = date(data.end);
  if (data.boundary !== "HALF_OPEN_START_INCLUSIVE_END_EXCLUSIVE" || Date.parse(start) >= Date.parse(end)) {
    return invalid();
  }
  return { range: analyticsRange(data.range), start, end, boundary: data.boundary };
}

function readBucketWindow(value: unknown): AnalyticsBucketWindow {
  const data = record(value);
  const base = readTimeWindow(data);
  return {
    ...base,
    bucketSize: bucketSize(data.bucketSize),
    bucketSeconds: integer(data.bucketSeconds, 1),
    bucketCount: integer(data.bucketCount, 1, 100),
  };
}

function readMonitorProjection(value: unknown): AnalyticsMonitorProjection {
  const data = record(value);
  const id = text(data.id);
  const { method, status, isActive } = data;
  if (!isMonitorId(id) ||
      (method !== "GET" && method !== "HEAD") ||
      (status !== "UP" && status !== "DOWN" && status !== "PENDING") ||
      typeof isActive !== "boolean") {
    return invalid();
  }
  // Explicitly construct an allowlisted object so any stray `url` field is discarded.
  return {
    id,
    name: text(data.name),
    method,
    isActive,
    status,
    statusSource: strictCheckSource(data.statusSource),
  };
}

function readProvenanceCounts(value: unknown): ProvenanceCounts {
  const data = record(value);
  return {
    LIVE: integer(data.LIVE, 0),
    SIMULATED: integer(data.SIMULATED, 0),
    UNKNOWN: integer(data.UNKNOWN, 0),
  };
}

function readLatencySummary(value: unknown): LatencySummary {
  const data = record(value);
  if (typeof data.isLowSample !== "boolean") return invalid();
  return {
    sampleCount: integer(data.sampleCount, 0),
    excludedCount: integer(data.excludedCount, 0),
    isLowSample: data.isLowSample,
    avgMs: nullableNonNegativeNumber(data.avgMs),
    minMs: nullableNonNegativeNumber(data.minMs),
    maxMs: nullableNonNegativeNumber(data.maxMs),
    p50Ms: nullableNonNegativeNumber(data.p50Ms),
    p95Ms: nullableNonNegativeNumber(data.p95Ms),
    p99Ms: nullableNonNegativeNumber(data.p99Ms),
  };
}

function readAnalyticsSummary(value: unknown): AnalyticsSummary {
  const data = record(value);
  const totalChecks = integer(data.totalChecks, 0);
  const upChecks = integer(data.upChecks, 0);
  const downChecks = integer(data.downChecks, 0);
  const latency = readLatencySummary(data.latency);
  if (upChecks + downChecks !== totalChecks ||
      latency.sampleCount + latency.excludedCount !== totalChecks) {
    return invalid();
  }
  return {
    totalChecks,
    upChecks,
    downChecks,
    observedSuccessRate: nullableNonNegativeNumber(data.observedSuccessRate, 100),
    latency,
  };
}

function readSeries(value: unknown, expectedCount: number): AnalyticsSeriesPoint[] {
  if (!Array.isArray(value) || value.length !== expectedCount) return invalid();
  return value.map((item) => {
    const data = record(item);
    const totalChecks = integer(data.totalChecks, 0);
    const upChecks = integer(data.upChecks, 0);
    const downChecks = integer(data.downChecks, 0);
    const latencySampleCount = integer(data.latencySampleCount, 0);
    if (upChecks + downChecks !== totalChecks || latencySampleCount > totalChecks) return invalid();
    return {
      bucketStart: date(data.bucketStart),
      totalChecks,
      upChecks,
      downChecks,
      observedSuccessRate: nullableNonNegativeNumber(data.observedSuccessRate, 100),
      avgResponseTimeMs: nullableNonNegativeNumber(data.avgResponseTimeMs),
      p95ResponseTimeMs: nullableNonNegativeNumber(data.p95ResponseTimeMs),
      latencySampleCount,
    };
  });
}

function readPagination(value: unknown, maxPage: number, maxLimit: number, maxOffset: number): PaginationMeta {
  const metadata = record(value);
  const page = integer(metadata.page, 1, maxPage);
  const limit = integer(metadata.limit, 1, maxLimit);
  const total = integer(metadata.total, 0);
  const totalPages = integer(metadata.totalPages, 0);
  if (totalPages !== Math.ceil(total / limit) || (page - 1) * limit > maxOffset) return invalid();
  return { page, limit, total, totalPages };
}

function readCheckErrorCode(value: unknown): SafeCheckErrorCode | null {
  if (value === null) return null;
  if (typeof value === "string" && safeErrorCodes.has(value)) return value as SafeCheckErrorCode;
  return invalid();
}

export function readMonitorChecks(value: unknown): MonitorChecksResult {
  const result = success(value);
  const metaRecord = record(result.meta);
  const monitor = readMonitorProjection(metaRecord.monitor);
  const window = readTimeWindow(metaRecord.window);
  const provenance = readProvenance(metaRecord.provenance);
  const pagination = readPagination(result.pagination, 500, 100, 10_000);
  const expectedLength = pagination.page > pagination.totalPages
    ? 0
    : Math.min(pagination.limit, pagination.total - (pagination.page - 1) * pagination.limit);
  if (!Array.isArray(result.data) || result.data.length !== expectedLength) return invalid();

  const rows: MonitorCheckHistoryItem[] = result.data.map((item) => {
    const data = record(item);
    const id = text(data.id);
    const monitorId = text(data.monitorId);
    const source = strictCheckSource(data.source);
    if (!isMonitorId(id) ||
        !isMonitorId(monitorId) ||
        monitorId !== monitor.id ||
        source !== provenance.source ||
        (data.status !== "UP" && data.status !== "DOWN")) {
      return invalid();
    }
    return {
      id,
      monitorId,
      status: data.status,
      source,
      statusCode: nullableInteger(data.statusCode, 100, 599),
      responseTime: nullableInteger(data.responseTime, 0, Number.MAX_SAFE_INTEGER),
      errorCode: readCheckErrorCode(data.errorCode),
      checkedAt: date(data.checkedAt),
    };
  });

  return { rows, meta: { monitor, window, provenance }, pagination };
}

export function readMonitorAnalytics(value: unknown): MonitorAnalyticsData {
  const data = record(success(value).data);
  const monitor = readMonitorProjection(data.monitor);
  const window = readBucketWindow(data.window);
  const provenance = readProvenance(data.provenance);
  const basis = readMeasurementBasis(data.basis);
  const summary = readAnalyticsSummary(data.summary);
  const provenanceCounts = readProvenanceCounts(data.provenanceCounts);
  if (typeof data.hasData !== "boolean" || data.hasData !== (summary.totalChecks > 0)) return invalid();
  return {
    monitor,
    window,
    provenance,
    basis,
    hasData: data.hasData,
    summary,
    provenanceCounts,
    series: readSeries(data.series, window.bucketCount),
  };
}

export function readAnalyticsOverview(value: unknown): AnalyticsOverviewData {
  const data = record(success(value).data);
  const window = readBucketWindow(data.window);
  const provenance = readProvenance(data.provenance);
  const basis = readMeasurementBasis(data.basis);
  const countsRecord = record(data.monitorCounts);
  const total = integer(countsRecord.total, 0);
  const active = integer(countsRecord.active, 0);
  const disabled = integer(countsRecord.disabled, 0);
  if (active + disabled !== total) return invalid();
  const summary = readAnalyticsSummary(data.summary);
  const provenanceCounts = readProvenanceCounts(data.provenanceCounts);
  const pagination = readPagination(data.pagination, 101, 50, 1_000);
  const expectedLength = pagination.page > pagination.totalPages
    ? 0
    : Math.min(pagination.limit, pagination.total - (pagination.page - 1) * pagination.limit);
  if (pagination.total !== total ||
      typeof data.hasData !== "boolean" ||
      data.hasData !== (summary.totalChecks > 0) ||
      !Array.isArray(data.monitors) ||
      data.monitors.length !== expectedLength) {
    return invalid();
  }

  const monitors: AnalyticsOverviewMonitorRow[] = data.monitors.map((item) => {
    const row = record(item);
    const projection = readMonitorProjection(row);
    const totalChecks = integer(row.totalChecks, 0);
    const upChecks = integer(row.upChecks, 0);
    const downChecks = integer(row.downChecks, 0);
    if (upChecks + downChecks !== totalChecks) return invalid();
    return {
      ...projection,
      totalChecks,
      upChecks,
      downChecks,
      observedSuccessRate: nullableNonNegativeNumber(row.observedSuccessRate, 100),
      avgResponseTimeMs: nullableNonNegativeNumber(row.avgResponseTimeMs),
      p95ResponseTimeMs: nullableNonNegativeNumber(row.p95ResponseTimeMs),
      provenanceCounts: readProvenanceCounts(row.provenanceCounts),
    };
  });

  return {
    window,
    provenance,
    basis,
    hasData: data.hasData,
    monitorCounts: { total, active, disabled },
    summary,
    provenanceCounts,
    series: readSeries(data.series, window.bucketCount),
    monitors,
    pagination,
  };
}

export type IncidentStatus = "OPEN" | "RESOLVED";
export type IncidentResolutionReason = "RECOVERED_BY_CHECK" | "CONFIG_RESET" | "LEGACY_UNKNOWN";

export interface IncidentProvenance {
  source: CheckSource;
  provenanceClass: CheckProvenanceClass;
  eligibleForLiveIncidents: boolean;
  attestationStatus: "UNATTESTED";
  disclaimer: string;
}

export interface IncidentCounts {
  open: number;
  resolved: number;
  total: number;
}

export interface IncidentItem {
  id: string;
  monitorId: string;
  monitor: AnalyticsMonitorProjection;
  source: CheckSource;
  status: IncidentStatus;
  errorCode: SafeCheckErrorCode | null;
  title: string;
  description: string | null;
  failureCount: number;
  startedAt: string;
  lastFailedAt: string | null;
  resolvedAt: string | null;
  durationSeconds: number | null;
  resolutionReason: IncidentResolutionReason | null;
  openedByCheckId: string | null;
  lastCheckId: string | null;
  resolvedByCheckId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IncidentListData {
  provenance: IncidentProvenance;
  counts: IncidentCounts;
  provenanceCounts: ProvenanceCounts;
  incidents: IncidentItem[];
  pagination: PaginationMeta;
}

export interface IncidentDetailData {
  provenance: IncidentProvenance;
  incident: IncidentItem;
}

export interface IncidentListQuery {
  source: CheckSource;
  status?: IncidentStatus;
  monitorId?: string;
  page: number;
  limit: number;
}

const resolutionReasons = new Set(["RECOVERED_BY_CHECK", "CONFIG_RESET", "LEGACY_UNKNOWN"]);

function readIncidentProvenance(value: unknown): IncidentProvenance {
  const data = record(value);
  const source = strictCheckSource(data.source);
  const expectedClass: CheckProvenanceClass =
    source === "LIVE"
      ? "LIVE_RECORDED"
      : source === "SIMULATED"
        ? "SIMULATED_FIXTURE"
        : "UNKNOWN_LEGACY";
  if (
    data.provenanceClass !== expectedClass ||
    typeof data.eligibleForLiveIncidents !== "boolean" ||
    data.eligibleForLiveIncidents !== (source === "LIVE") ||
    data.attestationStatus !== "UNATTESTED"
  ) {
    return invalid();
  }
  return {
    source,
    provenanceClass: expectedClass,
    eligibleForLiveIncidents: data.eligibleForLiveIncidents,
    attestationStatus: "UNATTESTED",
    disclaimer: text(data.disclaimer),
  };
}

function nullableId(value: unknown): string | null {
  if (value === null) return null;
  const parsed = text(value);
  return isMonitorId(parsed) ? parsed : invalid();
}

function readIncidentItem(value: unknown): IncidentItem {
  const data = record(value);
  const id = text(data.id);
  const monitorId = text(data.monitorId);
  const monitor = readMonitorProjection(data.monitor);
  const source = strictCheckSource(data.source);
  const status = data.status === "OPEN" || data.status === "RESOLVED" ? data.status : invalid();
  if (!isMonitorId(id) || !isMonitorId(monitorId) || monitorId !== monitor.id) return invalid();
  const startedAt = date(data.startedAt);
  const resolvedAt = data.resolvedAt === null ? null : date(data.resolvedAt);
  const lastFailedAt = data.lastFailedAt === null ? null : date(data.lastFailedAt);
  if ((status === "OPEN" && resolvedAt !== null) || (status === "RESOLVED" && resolvedAt === null)) {
    return invalid();
  }
  const durationSeconds = nullableInteger(data.durationSeconds, 0, Number.MAX_SAFE_INTEGER);
  if ((status === "OPEN" && durationSeconds !== null) || (status === "RESOLVED" && durationSeconds === null)) {
    return invalid();
  }
  let resolutionReason: IncidentResolutionReason | null = null;
  if (data.resolutionReason !== null) {
    if (typeof data.resolutionReason !== "string" || !resolutionReasons.has(data.resolutionReason)) {
      return invalid();
    }
    resolutionReason = data.resolutionReason as IncidentResolutionReason;
  }
  const description = data.description === null ? null : text(data.description);
  return {
    id,
    monitorId,
    monitor,
    source,
    status,
    errorCode: readCheckErrorCode(data.errorCode),
    title: text(data.title),
    description,
    failureCount: integer(data.failureCount, 1),
    startedAt,
    lastFailedAt,
    resolvedAt,
    durationSeconds,
    resolutionReason,
    openedByCheckId: nullableId(data.openedByCheckId),
    lastCheckId: nullableId(data.lastCheckId),
    resolvedByCheckId: nullableId(data.resolvedByCheckId),
    createdAt: date(data.createdAt),
    updatedAt: date(data.updatedAt),
  };
}

export function readIncidentList(value: unknown): IncidentListData {
  const data = record(success(value).data);
  const provenance = readIncidentProvenance(data.provenance);
  const countsRecord = record(data.counts);
  const open = integer(countsRecord.open, 0);
  const resolved = integer(countsRecord.resolved, 0);
  const total = integer(countsRecord.total, 0);
  if (open + resolved !== total) return invalid();
  const provenanceCounts = readProvenanceCounts(data.provenanceCounts);
  const pagination = readPagination(data.pagination, 500, 100, 10_000);
  const expectedLength = pagination.page > pagination.totalPages
    ? 0
    : Math.min(pagination.limit, pagination.total - (pagination.page - 1) * pagination.limit);
  if (!Array.isArray(data.incidents) || data.incidents.length !== expectedLength) return invalid();
  const incidents = data.incidents.map((item) => {
    const parsed = readIncidentItem(item);
    if (parsed.source !== provenance.source) return invalid();
    return parsed;
  });
  return {
    provenance,
    counts: { open, resolved, total },
    provenanceCounts,
    incidents,
    pagination,
  };
}

export function readIncidentDetail(value: unknown): IncidentDetailData {
  const data = record(success(value).data);
  const provenance = readIncidentProvenance(data.provenance);
  const incident = readIncidentItem(data.incident);
  if (incident.source !== provenance.source) return invalid();
  return { provenance, incident };
}

export type NotificationEventType = "INCIDENT_OPENED" | "INCIDENT_RESOLVED";

export interface NotificationProvenance {
  source: CheckSource;
  provenanceClass: CheckProvenanceClass;
  eligibleForLiveAlerts: boolean;
  attestationStatus: "UNATTESTED";
  disclaimer: string;
}

export interface NotificationIncidentSummary {
  id: string;
  status: IncidentStatus;
  errorCode: SafeCheckErrorCode | null;
  startedAt: string;
  resolvedAt: string | null;
  monitor: AnalyticsMonitorProjection;
}

export interface NotificationItem {
  id: string;
  incidentId: string;
  eventType: NotificationEventType;
  source: CheckSource;
  provenance: NotificationProvenance;
  title: string;
  message: string;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
  incident: NotificationIncidentSummary;
}

export interface NotificationUnreadData {
  unreadCount: number;
  unreadBySource: ProvenanceCounts;
}

export interface NotificationListData extends NotificationUnreadData {
  notifications: NotificationItem[];
  pagination: PaginationMeta;
}

export interface NotificationListQuery {
  source?: CheckSource;
  eventType?: NotificationEventType;
  unreadOnly?: boolean;
  page: number;
  limit: number;
}

function readNotificationProvenance(value: unknown): NotificationProvenance {
  const data = record(value);
  const source = strictCheckSource(data.source);
  const expectedClass: CheckProvenanceClass =
    source === "LIVE"
      ? "LIVE_RECORDED"
      : source === "SIMULATED"
        ? "SIMULATED_FIXTURE"
        : "UNKNOWN_LEGACY";
  if (
    data.provenanceClass !== expectedClass ||
    typeof data.eligibleForLiveAlerts !== "boolean" ||
    data.eligibleForLiveAlerts !== (source === "LIVE") ||
    data.attestationStatus !== "UNATTESTED"
  ) {
    return invalid();
  }
  return {
    source,
    provenanceClass: expectedClass,
    eligibleForLiveAlerts: data.eligibleForLiveAlerts,
    attestationStatus: "UNATTESTED",
    disclaimer: text(data.disclaimer),
  };
}

function readNotificationItem(value: unknown): NotificationItem {
  const data = record(value);
  const id = text(data.id);
  const incidentId = text(data.incidentId);
  const source = strictCheckSource(data.source);
  const provenance = readNotificationProvenance(data.provenance);
  const eventType =
    data.eventType === "INCIDENT_OPENED" || data.eventType === "INCIDENT_RESOLVED"
      ? data.eventType
      : invalid();
  if (!isMonitorId(id) || !isMonitorId(incidentId) || provenance.source !== source) {
    return invalid();
  }
  if (typeof data.isRead !== "boolean") return invalid();
  const readAt = data.readAt === null ? null : date(data.readAt);
  if (data.isRead !== (readAt !== null)) return invalid();

  const inc = record(data.incident);
  const incId = text(inc.id);
  if (!isMonitorId(incId) || incId !== incidentId) return invalid();
  const incStatus = inc.status === "OPEN" || inc.status === "RESOLVED" ? inc.status : invalid();
  const incStartedAt = date(inc.startedAt);
  const incResolvedAt = inc.resolvedAt === null ? null : date(inc.resolvedAt);
  const monitor = readMonitorProjection(inc.monitor);

  return {
    id,
    incidentId,
    eventType,
    source,
    provenance,
    title: text(data.title),
    message: text(data.message),
    isRead: data.isRead,
    readAt,
    createdAt: date(data.createdAt),
    incident: {
      id: incId,
      status: incStatus,
      errorCode: readCheckErrorCode(inc.errorCode),
      startedAt: incStartedAt,
      resolvedAt: incResolvedAt,
      monitor,
    },
  };
}

export function readNotificationUnreadCount(value: unknown): NotificationUnreadData {
  const data = record(success(value).data);
  const unreadCount = integer(data.unreadCount, 0);
  const unreadBySource = readProvenanceCounts(data.unreadBySource);
  return { unreadCount, unreadBySource };
}

export function readNotificationList(value: unknown): NotificationListData {
  const data = record(success(value).data);
  const unreadCount = integer(data.unreadCount, 0);
  const unreadBySource = readProvenanceCounts(data.unreadBySource);
  const pagination = readPagination(data.pagination, 500, 100, 10_000);
  const expectedLength = pagination.page > pagination.totalPages
    ? 0
    : Math.min(pagination.limit, pagination.total - (pagination.page - 1) * pagination.limit);
  if (!Array.isArray(data.notifications) || data.notifications.length !== expectedLength) {
    return invalid();
  }
  return {
    notifications: data.notifications.map(readNotificationItem),
    unreadCount,
    unreadBySource,
    pagination,
  };
}

export function readNotificationItemResponse(value: unknown): NotificationItem {
  return readNotificationItem(success(value).data);
}

export interface NotificationPreferences {
  incidentOpenedEnabled: boolean;
  incidentResolvedEnabled: boolean;
  updatedAt: string | null;
}

export interface UpdateNotificationPreferencesInput {
  incidentOpenedEnabled?: boolean;
  incidentResolvedEnabled?: boolean;
}

export function readNotificationPreferences(value: unknown): NotificationPreferences {
  const data = record(success(value).data);
  if (
    typeof data.incidentOpenedEnabled !== "boolean" ||
    typeof data.incidentResolvedEnabled !== "boolean"
  ) {
    return invalid();
  }
  const updatedAt = data.updatedAt === null ? null : date(data.updatedAt);
  return {
    incidentOpenedEnabled: data.incidentOpenedEnabled,
    incidentResolvedEnabled: data.incidentResolvedEnabled,
    updatedAt,
  };
}
