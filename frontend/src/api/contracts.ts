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

export interface MonitorRow {
  id: string;
  name: string;
  method: "GET" | "HEAD";
  status: "UP" | "DOWN" | "PENDING";
  isActive: boolean;
}

export interface MonitorSummary {
  total: number;
  recent: MonitorRow[];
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

  const recent = result.data.map((item: unknown): MonitorRow => {
    const monitor = record(item);
    const { method, status, isActive } = monitor;
    if ((method !== "GET" && method !== "HEAD") ||
        (status !== "UP" && status !== "DOWN" && status !== "PENDING") ||
        typeof isActive !== "boolean") return invalid();
    return { id: text(monitor.id), name: text(monitor.name), method, status, isActive };
  });

  return { total, recent };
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
