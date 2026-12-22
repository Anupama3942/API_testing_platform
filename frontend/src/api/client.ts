import {
  readDatabaseHealth, readLogin, readMonitorSummary, readPlatformHealth, readProfile,
} from "./contracts";
import type { Credentials, Registration } from "./contracts";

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

  constructor(kind: ApiFailure, status?: number) {
    super("The API request could not be completed.");
    this.kind = kind;
    this.status = status;
  }
}

type RequestOptions =
  | { path: "/api/auth/me" | "/api/monitors?page=1&limit=5"; token: string; signal: AbortSignal }
  | { path: "/api/auth/register" | "/api/auth/login"; body: Registration | Credentials; signal: AbortSignal }
  | { path: "/api/health" | "/api/health/database"; signal: AbortSignal };

async function request<T>(
  options: RequestOptions,
  read: (body: unknown, status: number) => T,
  expectedStatuses: readonly number[],
): Promise<T> {
  if (apiOrigin === null) throw new ApiError("configuration");
  options.signal.throwIfAborted();
  const url = new URL(options.path, apiOrigin);
  const headers = new Headers({ Accept: "application/json" });
  if ("token" in options) {
    if (url.origin !== apiOrigin ||
        (url.pathname !== "/api/auth/me" && url.pathname !== "/api/monitors")) {
      throw new ApiError("configuration");
    }
    headers.set("Authorization", `Bearer ${options.token}`);
  }
  if ("body" in options) headers.set("Content-Type", "application/json");

  const deadline = AbortSignal.timeout(10_000);
  const signal = AbortSignal.any([options.signal, deadline]);
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      method: "body" in options ? "POST" : "GET",
      body: "body" in options ? JSON.stringify(options.body) : undefined,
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
  if (!expectedStatuses.includes(response.status)) throw new ApiError("http", response.status);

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
  platformHealth: (signal: AbortSignal) =>
    request({ path: "/api/health", signal }, readPlatformHealth, [200]),
  databaseHealth: (signal: AbortSignal) =>
    request({ path: "/api/health/database", signal }, readDatabaseHealth, [200, 503]),
};
