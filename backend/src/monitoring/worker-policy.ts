import { Client } from "pg";
import type { ClientConfig } from "pg";
import type { DestinationPolicy } from "./destination-policy";
import type { DispatchTarget } from "./contracts";
import type { MonitorChanges } from "./monitor-changes";

export const DEFAULT_WORKER_LOCK_KEY = "automatic-monitoring-worker:primary";

export interface RevocableDestinationPolicy<T> extends DestinationPolicy<T> {
  revokeMonitor(monitorId: string): boolean;
  revokeAll(): number;
  isRevoked(monitorId: string): boolean;
  readonly activeGrantCount: number;
  readonly revokedGrantCount: number;
}

/**
 * Wraps a destination policy with immediate, fail-closed in-process revocation.
 * Calling `revokeMonitor` or `revokeAll` also invalidates matching monitor entries
 * in `MonitorChanges` so in-flight dispatch authorizations abort before submission.
 */
export function createRevocablePolicy<T extends DispatchTarget>(
  inner: DestinationPolicy<T>,
  changes: MonitorChanges,
): RevocableDestinationPolicy<T> {
  const known = new Set<string>(inner.monitorIds);
  const revoked = new Set<string>();
  let allRevoked = false;

  const isRevoked = (monitorId: string): boolean => allRevoked || revoked.has(monitorId);

  return {
    get monitorIds() {
      for (const id of inner.monitorIds) known.add(id);
      return inner.monitorIds.filter((id) => !isRevoked(id));
    },
    get activeGrantCount() {
      if (allRevoked) return 0;
      for (const id of inner.monitorIds) known.add(id);
      return inner.monitorIds.filter((id) => !revoked.has(id)).length;
    },
    get revokedGrantCount() {
      if (allRevoked) return known.size;
      return revoked.size;
    },
    isRevoked,
    approve(candidate) {
      if (isRevoked(candidate.id)) return null;
      return inner.approve(candidate);
    },
    revokeMonitor(monitorId) {
      if (revoked.has(monitorId)) return false;
      if (!known.has(monitorId) && !inner.monitorIds.includes(monitorId)) return false;
      known.add(monitorId);
      revoked.add(monitorId);
      changes.invalidate(monitorId);
      return true;
    },
    revokeAll() {
      if (allRevoked) return 0;
      for (const id of inner.monitorIds) known.add(id);
      const remaining = [...known].filter((id) => !revoked.has(id));
      allRevoked = true;
      for (const id of remaining) {
        revoked.add(id);
        changes.invalidate(id);
      }
      return remaining.length;
    },
  };
}

export interface WorkerLease {
  verify(): Promise<boolean>;
  release(): Promise<void>;
}

export class WorkerLeaseError extends Error {
  constructor(readonly code: "WORKER_LOCK_FAILED" | "WORKER_ALREADY_ACTIVE" | "DATABASE_URL_REQUIRED") {
    super(code);
  }
}

class LocalTlsUnavailable extends Error {}

function parseLockClientConfig(databaseUrl: string): {
  config: ClientConfig;
  allowLocalPlaintext: boolean;
} {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new WorkerLeaseError("DATABASE_URL_REQUIRED");
  }
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.slice(1));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const sslMode = url.searchParams.get("sslmode");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !user ||
    !host ||
    !database ||
    url.hash ||
    url.searchParams.getAll("sslmode").length > 1 ||
    ![null, "disable", "prefer", "require"].includes(sslMode)
  ) {
    throw new WorkerLeaseError("DATABASE_URL_REQUIRED");
  }
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  return {
    config: {
      user,
      password: () => password,
      host,
      port: Number(url.port || 5432),
      database,
      ssl: sslMode === "disable" ? false : { rejectUnauthorized: true },
      connectionTimeoutMillis: 2000,
      statement_timeout: 2000,
      lock_timeout: 500,
      options: "-c search_path=pg_catalog",
      application_name: "nextroapi-monitoring-worker",
    },
    allowLocalPlaintext: loopback && (sslMode === null || sslMode === "prefer"),
  };
}

async function connectClient(config: ClientConfig): Promise<Client> {
  const client = new Client(config);
  client.on("error", () => {
    // Handled via lost flag and periodic lease verification.
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    if (error instanceof Error && error.message === "The server does not support SSL connections") {
      throw new LocalTlsUnavailable();
    }
    throw error;
  }
}

/**
 * Acquires a single-instance PostgreSQL session advisory lock for the worker.
 * If the worker process crashes or loses TCP connectivity, PostgreSQL releases the lock
 * automatically so a replacement instance can recover safely.
 */
export async function acquireWorkerLease(
  databaseUrl: string,
  lockKey: string = DEFAULT_WORKER_LOCK_KEY,
  onLost?: () => void,
): Promise<WorkerLease> {
  const parsed = parseLockClientConfig(databaseUrl);
  let client: Client;
  try {
    try {
      client = await connectClient(parsed.config);
    } catch (error) {
      if (!parsed.allowLocalPlaintext || !(error instanceof LocalTlsUnavailable)) {
        throw error;
      }
      client = await connectClient({ ...parsed.config, ssl: false });
    }
  } catch {
    throw new WorkerLeaseError("WORKER_LOCK_FAILED");
  }

  let lost = false;
  let released = false;
  const markLost = () => {
    if (lost || released) return;
    lost = true;
    onLost?.();
  };
  client.once("end", markLost);
  client.on("error", markLost);

  try {
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1, 0)) AS locked",
      [lockKey],
    );
    if (result.rows[0]?.locked !== true) {
      released = true;
      await client.end().catch(() => undefined);
      throw new WorkerLeaseError("WORKER_ALREADY_ACTIVE");
    }
  } catch (error) {
    released = true;
    await client.end().catch(() => undefined);
    if (error instanceof WorkerLeaseError) throw error;
    throw new WorkerLeaseError("WORKER_LOCK_FAILED");
  }

  return {
    async verify() {
      if (lost || released) return false;
      try {
        const res = await client.query<{ ok: number }>("SELECT 1 AS ok");
        if (res.rows[0]?.ok !== 1) {
          markLost();
          return false;
        }
        return true;
      } catch {
        markLost();
        return false;
      }
    },
    async release() {
      if (released) return;
      released = true;
      client.off("end", markLost);
      await client
        .query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))", [lockKey])
        .catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}
