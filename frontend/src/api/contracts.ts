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
