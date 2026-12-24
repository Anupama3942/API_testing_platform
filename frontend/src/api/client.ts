import {
  isMonitorId, monitorValidationFields, readAnalyticsOverview, readDatabaseHealth,
  readIncidentDetail, readIncidentList, readLogin, readMonitorAnalytics, readMonitorChecks,
  readMonitorDetail, readMonitorList, readMonitorSummary, readNotificationItemResponse,
  readNotificationList, readNotificationPreferences, readNotificationUnreadCount, readPlatformHealth, readProfile,
} from "./contracts";
import type {
  AnalyticsOverviewQuery, Credentials, IncidentListQuery, MonitorAnalyticsQuery,
  MonitorChecksQuery, MonitorFields, MonitorQuery, NotificationListQuery, Registration,
  UpdateNotificationPreferencesInput,
} from "./contracts";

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
  readonly writeUnconfirmed: boolean;

  constructor(
    kind: ApiFailure,
    status?: number,
    invalidFields: readonly (keyof MonitorFields)[] = [],
    monitorBusy = false,
    writeUnconfirmed = false,
  ) {
    super("The API request could not be completed.");
    this.kind = kind;
    this.status = status;
    this.invalidFields = invalidFields;
    this.monitorBusy = monitorBusy;
    this.writeUnconfirmed = writeUnconfirmed;
  }
}

interface RequestOptions {
  path: string;
  token?: string;
  body?: Credentials | Registration | Partial<MonitorFields> | UpdateNotificationPreferencesInput;
  method?: "PATCH" | "DELETE";
  signal: AbortSignal;
}

const monitorPath = "/api/monitors";
const analyticsOverviewBasePath = "/api/analytics/overview";
const incidentsBasePath = "/api/incidents";
const notificationsBasePath = "/api/notifications";
const notificationsUnreadPath = "/api/notifications/unread-count";
const notificationPreferencesPath = "/api/notification-preferences";

function notificationReadPath(id: string) {
  if (!isMonitorId(id)) throw new ApiError("configuration");
  return `${notificationsBasePath}/${id}/read`;
}

function notificationsListPath(query: NotificationListQuery) {
  const params = new URLSearchParams({
    page: String(query.page),
    limit: String(query.limit),
  });
  if (query.source) params.set("source", query.source);
  if (query.eventType) params.set("eventType", query.eventType);
  if (query.unreadOnly !== undefined) params.set("unreadOnly", String(query.unreadOnly));
  return `${notificationsBasePath}?${params}`;
}

function incidentItemPath(id: string) {
  if (!isMonitorId(id)) throw new ApiError("configuration");
  return `${incidentsBasePath}/${id}`;
}

function incidentsListPath(query: IncidentListQuery) {
  const params = new URLSearchParams({
    source: query.source,
    page: String(query.page),
    limit: String(query.limit),
  });
  if (query.status) params.set("status", query.status);
  if (query.monitorId) {
    if (!isMonitorId(query.monitorId)) throw new ApiError("configuration");
    params.set("monitorId", query.monitorId);
  }
  return `${incidentsBasePath}?${params}`;
}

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

function overviewPath(query: AnalyticsOverviewQuery) {
  const params = new URLSearchParams({
    range: query.range,
    source: query.source,
    page: String(query.page),
    limit: String(query.limit),
  });
  return `${analyticsOverviewBasePath}?${params}`;
}

function monitorAnalyticsPath(id: string, query: MonitorAnalyticsQuery) {
  const params = new URLSearchParams({ range: query.range, source: query.source });
  return `${itemPath(id)}/analytics?${params}`;
}

function monitorChecksPath(id: string, query: MonitorChecksQuery) {
  const params = new URLSearchParams({
    range: query.range,
    source: query.source,
    page: String(query.page),
    limit: String(query.limit),
  });
  if (query.status) params.set("status", query.status);
  return `${itemPath(id)}/checks?${params}`;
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
  const itemMatch = /^\/api\/monitors\/([^/]+)(?:\/(checks|analytics))?$/.exec(url.pathname);
  const monitorEndpoint = url.pathname === monitorPath || !!(itemMatch && isMonitorId(itemMatch[1]));
  const analyticsOverviewEndpoint = url.pathname === analyticsOverviewBasePath;
  const incidentMatch = /^\/api\/incidents\/([^/]+)$/.exec(url.pathname);
  const incidentEndpoint = url.pathname === incidentsBasePath || !!(incidentMatch && isMonitorId(incidentMatch[1]));
  const notificationReadMatch = /^\/api\/notifications\/([^/]+)\/read$/.exec(url.pathname);
  const notificationEndpoint =
    url.pathname === notificationsBasePath ||
    url.pathname === notificationsUnreadPath ||
    url.pathname === notificationPreferencesPath ||
    !!(notificationReadMatch && isMonitorId(notificationReadMatch[1]));
  const protectedEndpoint =
    monitorEndpoint || analyticsOverviewEndpoint || incidentEndpoint || notificationEndpoint;
  if (options.token !== undefined) {
    if (url.origin !== apiOrigin ||
        (url.pathname !== "/api/auth/me" && !protectedEndpoint)) {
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
    let writeUnconfirmed = false;
    if (response.status === 400 && monitorEndpoint && options.body !== undefined) {
      const body: unknown = await response.json().catch(() => null);
      options.signal.throwIfAborted();
      invalidFields = monitorValidationFields(body);
    }
    if (response.status === 503 && protectedEndpoint) {
      const body: unknown = await response.json().catch(() => null);
      options.signal.throwIfAborted();
      const code = typeof body === "object" && body !== null && "code" in body ? body.code : undefined;
      monitorBusy = code === "MONITOR_BUSY";
      writeUnconfirmed = code === "MONITOR_WRITE_UNCONFIRMED";
    }
    throw new ApiError("http", response.status, invalidFields, monitorBusy, writeUnconfirmed);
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
  analyticsOverview: (token: string, query: AnalyticsOverviewQuery, signal: AbortSignal) =>
    request({ path: overviewPath(query), token, signal }, readAnalyticsOverview, [200]),
  monitorAnalytics: (token: string, id: string, query: MonitorAnalyticsQuery, signal: AbortSignal) =>
    request({ path: monitorAnalyticsPath(id, query), token, signal }, readMonitorAnalytics, [200]),
  monitorChecks: (token: string, id: string, query: MonitorChecksQuery, signal: AbortSignal) =>
    request({ path: monitorChecksPath(id, query), token, signal }, readMonitorChecks, [200]),
  listIncidents: (token: string, query: IncidentListQuery, signal: AbortSignal) =>
    request({ path: incidentsListPath(query), token, signal }, readIncidentList, [200]),
  getIncident: (token: string, id: string, signal: AbortSignal) =>
    request({ path: incidentItemPath(id), token, signal }, readIncidentDetail, [200]),
  listNotifications: (token: string, query: NotificationListQuery, signal: AbortSignal) =>
    request({ path: notificationsListPath(query), token, signal }, readNotificationList, [200]),
  unreadNotificationCount: (token: string, signal: AbortSignal) =>
    request({ path: notificationsUnreadPath, token, signal }, readNotificationUnreadCount, [200]),
  markNotificationRead: (token: string, id: string, signal: AbortSignal) =>
    request({ path: notificationReadPath(id), token, method: "PATCH", signal }, readNotificationItemResponse, [200]),
  getNotificationPreferences: (token: string, signal: AbortSignal) =>
    request({ path: notificationPreferencesPath, token, signal }, readNotificationPreferences, [200]),
  updateNotificationPreferences: (token: string, body: UpdateNotificationPreferencesInput, signal: AbortSignal) =>
    request({ path: notificationPreferencesPath, token, method: "PATCH", body, signal }, readNotificationPreferences, [200]),
  platformHealth: (signal: AbortSignal) =>
    request({ path: "/api/health", signal }, readPlatformHealth, [200]),
  databaseHealth: (signal: AbortSignal) =>
    request({ path: "/api/health/database", signal }, readDatabaseHealth, [200, 503]),
};
