import { Prisma } from "@prisma/client";
import type { HttpMethod, PrismaClient } from "@prisma/client";
import { MAX_GRANTS } from "./contracts";
import type { DispatchTarget } from "./contracts";
import type { DestinationPolicy } from "./destination-policy";
import { endpointUrl, MAX_LIVE_ADDRESSES, publicAddress } from "./live-destination-policy";
import type { LiveEndpoint, LivePolicy, LiveTarget } from "./live-destination-policy";
import { boundedTransaction } from "./monitor-transaction";

export interface ValidatedMonitoringGrant {
  readonly id: string;
  readonly monitorId: string;
  readonly userId: string;
  readonly url: string;
  readonly hostname: string;
  readonly path: string;
  readonly method: HttpMethod;
  readonly addresses: readonly string[];
  readonly expiresAt: Date | null;
}

export interface LoadedGrants {
  readonly grants: ReadonlyMap<string, ValidatedMonitoringGrant>;
  readonly rejectedCount: number;
}

export interface DatabaseGrantPolicy extends DestinationPolicy<DispatchTarget> {
  readonly activeMonitorIds: readonly string[];
  /**
   * Reloads active grants from PostgreSQL and returns monitor IDs that were
   * previously authorized and must now be revoked immediately.
   */
  refresh(now?: Date): Promise<{ revokedIds: string[]; activeCount: number; rejectedCount: number }>;
  getGrant(monitorId: string): ValidatedMonitoringGrant | undefined;
}

function validateGrantRow(
  row: {
    id: string;
    monitorId: string;
    userId: string;
    approvedUrl: string;
    approvedMethod: HttpMethod;
    approvedAddresses: string[];
    approvedAt: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
    monitor: {
      id: string;
      userId: string;
      url: string;
      method: HttpMethod;
      isActive: boolean;
      interval: number;
    };
  },
  nowMs: number,
): ValidatedMonitoringGrant | null {
  if (row.revokedAt !== null) return null;
  if (row.expiresAt !== null && row.expiresAt.getTime() <= nowMs) return null;
  if (!row.monitor.isActive) return null;
  if (row.monitor.interval < 60) return null;

  // Enforce strict tenant, monitor, URL, and method binding against live monitor row.
  if (
    row.monitorId !== row.monitor.id ||
    row.userId !== row.monitor.userId ||
    row.approvedUrl !== row.monitor.url ||
    row.approvedMethod !== row.monitor.method
  ) {
    return null;
  }

  const parsedUrl = endpointUrl(row.approvedUrl);
  if (!parsedUrl) return null;

  if (row.approvedAddresses.length < 1 || row.approvedAddresses.length > MAX_LIVE_ADDRESSES) {
    return null;
  }
  const addresses: string[] = [];
  for (const raw of row.approvedAddresses) {
    const valid = publicAddress(raw);
    if (!valid || addresses.includes(valid)) return null;
    addresses.push(valid);
  }

  return Object.freeze({
    id: row.id,
    monitorId: row.monitorId,
    userId: row.userId,
    url: row.approvedUrl,
    hostname: parsedUrl.hostname,
    path: parsedUrl.pathname,
    method: row.approvedMethod,
    addresses: Object.freeze(addresses),
    expiresAt: row.expiresAt,
  });
}

/**
 * Loads active operator-approved grants from PostgreSQL, failing closed for any
 * expired, revoked, mismatched, non-canonical, or non-public-IP grant row.
 */
export async function loadActiveGrants(
  prisma: PrismaClient,
  now: Date = new Date(),
  limit: number = MAX_GRANTS,
): Promise<LoadedGrants> {
  const safeLimit = Math.max(1, Math.min(limit, MAX_GRANTS));
  const nowMs = now.getTime();
  const rows = await boundedTransaction(
    prisma,
    (tx) =>
      tx.monitoringGrant.findMany({
        where: { revokedAt: null },
        orderBy: { monitorId: "asc" },
        take: safeLimit,
        select: {
          id: true,
          monitorId: true,
          userId: true,
          approvedUrl: true,
          approvedMethod: true,
          approvedAddresses: true,
          approvedAt: true,
          expiresAt: true,
          revokedAt: true,
          monitor: {
            select: {
              id: true,
              userId: true,
              url: true,
              method: true,
              isActive: true,
              interval: true,
            },
          },
        },
      }),
    Prisma.TransactionIsolationLevel.ReadCommitted,
  );

  const grants = new Map<string, ValidatedMonitoringGrant>();
  let rejectedCount = 0;
  for (const row of rows) {
    const validated = validateGrantRow(row, nowMs);
    if (!validated) {
      rejectedCount++;
      continue;
    }
    grants.set(validated.monitorId, validated);
  }
  return { grants, rejectedCount };
}

export async function createDatabaseGrantPolicy(
  prisma: PrismaClient,
  options: { now?: () => Date; maxGrants?: number } = {},
): Promise<DatabaseGrantPolicy> {
  const now = options.now ?? (() => new Date());
  const maxGrants = options.maxGrants ?? MAX_GRANTS;
  let current = (await loadActiveGrants(prisma, now(), maxGrants)).grants;

  return {
    get monitorIds() {
      return Object.freeze([...current.keys()]);
    },
    get activeMonitorIds() {
      return Object.freeze([...current.keys()]);
    },
    getGrant(monitorId) {
      return current.get(monitorId);
    },
    approve(candidate) {
      const grant = current.get(candidate.id);
      if (!grant) return null;
      if (grant.expiresAt !== null && grant.expiresAt.getTime() <= now().getTime()) {
        return null;
      }
      if (
        grant.userId !== candidate.userId ||
        grant.url !== candidate.url ||
        grant.method !== candidate.method
      ) {
        return null;
      }
      return {
        destination: grant.hostname,
        target: {
          id: candidate.id,
          userId: candidate.userId,
          url: candidate.url,
          method: candidate.method,
        },
      };
    },
    async refresh(at = now()) {
      const loaded = await loadActiveGrants(prisma, at, maxGrants);
      const revokedIds: string[] = [];
      for (const [monitorId, previous] of current) {
        const next = loaded.grants.get(monitorId);
        if (
          !next ||
          next.id !== previous.id ||
          next.userId !== previous.userId ||
          next.url !== previous.url ||
          next.method !== previous.method ||
          next.addresses.join(",") !== previous.addresses.join(",")
        ) {
          revokedIds.push(monitorId);
        }
      }
      current = loaded.grants;
      return {
        revokedIds,
        activeCount: current.size,
        rejectedCount: loaded.rejectedCount,
      };
    },
  };
}

/**
 * Adapts a PostgreSQL-backed `DatabaseGrantPolicy` into the `LivePolicy` contract
 * required by `createLiveTransport`. Returns a reference-stable frozen `LiveEndpoint`
 * while the grant remains active and unchanged so `policy.authorize(target) !== endpoint`
 * synchronously catches any revocation, expiry, or grant mutation across `await`.
 */
export function createDatabaseLivePolicy(
  dbPolicy: DatabaseGrantPolicy,
  options: { now?: () => Date; isRevoked?: (monitorId: string) => boolean } = {},
): LivePolicy {
  const now = options.now ?? (() => new Date());
  const isRevoked = options.isRevoked ?? (() => false);
  const endpoints = new Map<string, { signature: string; endpoint: LiveEndpoint }>();

  const authorize = (target: LiveTarget): LiveEndpoint | null => {
    if (isRevoked(target.id)) {
      endpoints.delete(target.id);
      return null;
    }
    if (target.method !== "GET" && target.method !== "HEAD") {
      endpoints.delete(target.id);
      return null;
    }
    const grant = dbPolicy.getGrant(target.id);
    if (!grant) {
      endpoints.delete(target.id);
      return null;
    }
    if (grant.expiresAt !== null && grant.expiresAt.getTime() <= now().getTime()) {
      endpoints.delete(target.id);
      return null;
    }
    if (
      grant.userId !== target.userId ||
      grant.url !== target.url ||
      grant.method !== target.method
    ) {
      return null;
    }
    const signature = JSON.stringify([
      grant.id,
      grant.userId,
      grant.url,
      grant.method,
      grant.hostname,
      grant.path,
      grant.addresses,
    ]);
    const cached = endpoints.get(target.id);
    if (cached && cached.signature === signature) {
      return cached.endpoint;
    }
    const endpoint: LiveEndpoint = Object.freeze({
      hostname: grant.hostname,
      path: grant.path,
      addresses: Object.freeze([...grant.addresses]),
    });
    endpoints.set(target.id, { signature, endpoint });
    return endpoint;
  };

  return {
    get monitorIds() {
      return Object.freeze(dbPolicy.monitorIds.filter((id) => !isRevoked(id)));
    },
    approve(candidate) {
      const endpoint = authorize(candidate);
      if (!endpoint) return null;
      return {
        destination: endpoint.hostname,
        target: {
          id: candidate.id,
          userId: candidate.userId,
          url: candidate.url,
          method: candidate.method,
        },
      };
    },
    authorize,
  };
}

export class GrantValidationError extends Error {
  constructor(readonly code: "GRANT_INVALID" | "MONITOR_NOT_FOUND" | "GRANT_ALREADY_REVOKED") {
    super(code);
  }
}

export async function createOperatorGrant(
  prisma: PrismaClient,
  input: {
    monitorId: string;
    userId: string;
    approvedUrl: string;
    approvedMethod: HttpMethod;
    approvedAddresses: readonly string[];
    approvedBy: string;
    expiresAt?: Date | null;
  },
): Promise<{ id: string; monitorId: string }> {
  if (
    !endpointUrl(input.approvedUrl) ||
    input.approvedAddresses.length < 1 ||
    input.approvedAddresses.length > MAX_LIVE_ADDRESSES ||
    input.approvedBy.trim().length < 1 ||
    input.approvedBy.trim().length > 120
  ) {
    throw new GrantValidationError("GRANT_INVALID");
  }
  const normalizedAddresses: string[] = [];
  for (const raw of input.approvedAddresses) {
    const valid = publicAddress(raw);
    if (!valid || normalizedAddresses.includes(valid)) {
      throw new GrantValidationError("GRANT_INVALID");
    }
    normalizedAddresses.push(valid);
  }

  return boundedTransaction(prisma, async (tx) => {
    const monitor = await tx.monitor.findFirst({
      where: {
        id: input.monitorId,
        userId: input.userId,
        url: input.approvedUrl,
        method: input.approvedMethod,
        isActive: true,
      },
      select: { id: true, interval: true },
    });
    if (!monitor || monitor.interval < 60) {
      throw new GrantValidationError("MONITOR_NOT_FOUND");
    }
    return tx.monitoringGrant.create({
      data: {
        monitorId: input.monitorId,
        userId: input.userId,
        approvedUrl: input.approvedUrl,
        approvedMethod: input.approvedMethod,
        approvedAddresses: normalizedAddresses,
        approvedBy: input.approvedBy.trim(),
        expiresAt: input.expiresAt ?? null,
      },
      select: { id: true, monitorId: true },
    });
  });
}

export async function revokeOperatorGrant(
  prisma: PrismaClient,
  monitorId: string,
  reason = "OPERATOR_REVOKED",
): Promise<boolean> {
  const safeReason = reason.trim().slice(0, 120) || "OPERATOR_REVOKED";
  const result = await boundedTransaction(prisma, async (tx) =>
    tx.monitoringGrant.updateMany({
      where: { monitorId, revokedAt: null },
      data: {
        revokedAt: new Date(),
        revocationReason: safeReason,
      },
    }),
  );
  return result.count > 0;
}
