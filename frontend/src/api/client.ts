import {
  isMonitorId, monitorValidationFields, readDatabaseHealth, readLogin, readMonitorDetail,
  readMonitorList, readMonitorSummary, readPlatformHealth, readProfile,
} from "./contracts";
import type { Credentials, MonitorFields, MonitorQuery, Registration } from "./contracts";

function resolveOrigin(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export const apiOrigin = resolveOrigin(import.meta.env.VITE_API_BASE_URL);

type ApiFailure = "http" | "network" | "timeout" | "invalid-response" | "configuration";

export class ApiError extends Error {
  readonly kind: ApiFailure;
  readonly status: number | undefined;
  readonly invalidFields: readonly (keyof MonitorFields)[];
  readonly monitorBusy: boolean;

  constructor(kind: ApiFailure, status?: number, invalidFields: readonly (keyof MonitorFields)[] = [], monitorBusy = false) {
    super("The API request could not be completed.");
    this.kind = kind;
    this.status = status;
    this.invalidFields = invalidFields;
    this.monitorBusy = monitorBusy;
  }
}

interface RequestOptions {
  path: string;
  token?: string;
  body?: Credentials | Registration | Partial<MonitorFields>;
  method?: "PATCH" | "DELETE";
  signal: AbortSignal;
}

const monitorPath = "/api/monitors";

function itemPath(id: string) {
  if (!isMonitorId(id)) throw new ApiError("configuration");
  return `${monitorPath}/${id}`;
}

function listPath(query: MonitorQuery) {
  const params = new URLSearchParams({ page: String(query.page), limit: String(query.limit) });
  if (query.search) params.set("search", query.search);
  if (query.status) params.set("status", query.status);
  if (query.isActive !== undefined) params.set("isActive", String(query.isActive));
  return `${monitorPath}?${params}`;
}

async function request<T>(
  options: RequestOptions,
  read: (body: unknown, status: number) => T,
  expectedStatuses: readonly number[],
): Promise<T> {
  if (apiOrigin === null) throw new ApiError("configuration");
  options.signal.throwIfAborted();
  const url = new URL(options.path, apiOrigin);
  const headers = new Headers({ Accept: "application/json" });
  const itemId = /^\/api\/monitors\/([^/]+)$/.exec(url.pathname)?.[1];
  const monitorEndpoint = url.pathname === monitorPath || !!(itemId && isMonitorId(itemId));
  if (options.token !== undefined) {
    if (url.origin !== apiOrigin ||
        (url.pathname !== "/api/auth/me" && !monitorEndpoint)) {
      throw new ApiError("configuration");
    }
    headers.set("Authorization", `Bearer ${options.token}`);
  }
  if (options.body !== undefined) headers.set("Content-Type", "application/json");

  const deadline = AbortSignal.timeout(10_000);
  const signal = AbortSignal.any([options.signal, deadline]);
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    options.signal.throwIfAborted();
    throw new ApiError(deadline.aborted ? "timeout" : "network");
  }
  options.signal.throwIfAborted();
  if (!expectedStatuses.includes(response.status)) {
    let invalidFields: (keyof MonitorFields)[] = [];
    let monitorBusy = false;
    if (response.status === 400 && monitorEndpoint && options.body !== undefined) {
      const body: unknown = await response.json().catch(() => null);
      options.signal.throwIfAborted();
      invalidFields = monitorValidationFields(body);
    }
    if (response.status === 503 && monitorEndpoint && (options.method !== undefined || options.body !== undefined)) {
      const body: unknown = await response.json().catch(() => null);
      options.signal.throwIfAborted();
      monitorBusy = typeof body === "object" && body !== null &&
        "code" in body && body.code === "MONITOR_BUSY";
    }
    throw new ApiError("http", response.status, invalidFields, monitorBusy);
  }
  if (response.status === 204) return read(undefined, 204);

  try {
    const body: unknown = await response.json();
    options.signal.throwIfAborted();
    return read(body, response.status);
  } catch {
    options.signal.throwIfAborted();
    throw new ApiError(deadline.aborted ? "timeout" : "invalid-response");
  }
}

export const api = {
  register: (body: Registration, signal: AbortSignal) =>
    request({ path: "/api/auth/register", body, signal }, readProfile, [201]),
  login: (body: Credentials, signal: AbortSignal) =>
    request({ path: "/api/auth/login", body, signal }, readLogin, [200]),
  profile: (token: string, signal: AbortSignal) =>
    request({ path: "/api/auth/me", token, signal }, readProfile, [200]),
  monitors: (token: string, signal: AbortSignal) =>
    request({ path: "/api/monitors?page=1&limit=5", token, signal }, readMonitorSummary, [200]),
  listMonitors: (token: string, query: MonitorQuery, signal: AbortSignal) =>
    request({ path: listPath(query), token, signal }, readMonitorList, [200]),
  getMonitor: (token: string, id: string, signal: AbortSignal) =>
    request({ path: itemPath(id), token, signal }, readMonitorDetail, [200]),
  createMonitor: (token: string, body: MonitorFields, signal: AbortSignal) =>
    request({ path: monitorPath, token, body, signal }, readMonitorDetail, [201]),
  updateMonitor: (token: string, id: string, body: Partial<MonitorFields>, signal: AbortSignal) =>
    request({ path: itemPath(id), token, body, method: "PATCH", signal }, readMonitorDetail, [200]),
  deleteMonitor: (token: string, id: string, signal: AbortSignal) =>
    request({ path: itemPath(id), token, method: "DELETE", signal }, () => undefined, [204]),
  platformHealth: (signal: AbortSignal) =>
    request({ path: "/api/health", signal }, readPlatformHealth, [200]),
  databaseHealth: (signal: AbortSignal) =>
    request({ path: "/api/health/database", signal }, readDatabaseHealth, [200, 503]),
};
