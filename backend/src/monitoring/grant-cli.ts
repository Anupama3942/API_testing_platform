import { lookup } from "node:dns/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import type { HttpMethod } from "@prisma/client";
import { z } from "zod";
import {
  createOperatorGrant,
  GrantValidationError,
  revokeOperatorGrant,
} from "./grant-store";
import { endpointUrl, MAX_LIVE_ADDRESSES, publicAddress } from "./live-destination-policy";
import { boundedTransaction } from "./monitor-transaction";

export type GrantCliCommand = "list" | "inspect" | "create" | "revoke";

export class GrantCliError extends Error {
  constructor(
    readonly code:
      | "INVALID_ARGUMENTS"
      | "CONFIRMATION_REQUIRED"
      | "DATABASE_URL_REQUIRED"
      | "UNSAFE_ENVIRONMENT"
      | "INVALID_DESTINATION"
      | "DNS_RESOLUTION_FAILED"
      | "NON_PUBLIC_DNS_ANSWER"
      | "INVALID_EXPIRY"
      | "MONITOR_NOT_FOUND"
      | "GRANT_INVALID"
      | "GRANT_ALREADY_EXISTS"
      | "GRANT_NOT_FOUND",
  ) {
    super(code);
  }
}

export interface ParsedGrantCliArgs {
  readonly command: GrantCliCommand;
  readonly monitorId?: string;
  readonly userId?: string;
  readonly url?: string;
  readonly method?: HttpMethod;
  readonly addresses?: readonly string[];
  readonly approvedBy?: string;
  readonly expiresAt?: Date | null;
  readonly reason?: string;
  readonly includeRevoked: boolean;
  readonly limit: number;
  readonly confirm: boolean;
  readonly dryRun: boolean;
}

export interface GrantCliDependencies {
  readonly prisma?: PrismaClient;
  readonly environment: NodeJS.ProcessEnv;
  readonly resolveAddresses?: (hostname: string) => Promise<readonly string[]>;
  readonly now?: () => Date;
  readonly stdout?: (line: string) => void;
}

const uuidSchema = z.string().uuid();
const methodSchema = z.enum(["GET", "HEAD"]);
const safeText = /^[A-Za-z0-9._:@ -]{1,120}$/;

function hasUnsafeProxyOrTlsEnv(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([name, value]) => {
    if (!value) return false;
    if (/^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i.test(name)) return true;
    if (name === "NODE_USE_ENV_PROXY" && value !== "0") return true;
    if (name === "NODE_TLS_REJECT_UNAUTHORIZED" && value === "0") return true;
    if (/^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(name)) return true;
    if (
      name === "NODE_OPTIONS" &&
      /--(?:use-env-proxy|use-openssl-ca|use-bundled-ca|tls-min-v1\.[01]|tls-cipher-list)(?:\s|=|$)/i.test(value)
    ) {
      return true;
    }
    return false;
  });
}

function summarizeUrl(raw: string): { hostname: string; path: string } | null {
  const parsed = endpointUrl(raw);
  return parsed ? { hostname: parsed.hostname, path: parsed.pathname } : null;
}

function requireValue(argv: readonly string[], index: number, flag: string): [string, number] {
  const arg = argv[index];
  if (arg.startsWith(`${flag}=`)) {
    const val = arg.slice(flag.length + 1);
    if (!val) throw new GrantCliError("INVALID_ARGUMENTS");
    return [val, index];
  }
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) {
    throw new GrantCliError("INVALID_ARGUMENTS");
  }
  return [next, index + 1];
}

export function parseGrantCliArgs(argv: readonly string[]): ParsedGrantCliArgs {
  if (argv.length === 0) throw new GrantCliError("INVALID_ARGUMENTS");
  const command = argv[0];
  if (command !== "list" && command !== "inspect" && command !== "create" && command !== "revoke") {
    throw new GrantCliError("INVALID_ARGUMENTS");
  }

  let monitorId: string | undefined;
  let userId: string | undefined;
  let url: string | undefined;
  let method: HttpMethod | undefined;
  let addresses: string[] | undefined;
  let approvedBy: string | undefined;
  let expiresAt: Date | null | undefined;
  let reason: string | undefined;
  let includeRevoked = false;
  let limit = 50;
  let confirm = false;
  let dryRun = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--confirm") {
      confirm = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--include-revoked") {
      includeRevoked = true;
      continue;
    }
    if (arg === "--monitor-id" || arg.startsWith("--monitor-id=")) {
      const [raw, next] = requireValue(argv, i, "--monitor-id");
      i = next;
      if (!uuidSchema.safeParse(raw).success) throw new GrantCliError("INVALID_ARGUMENTS");
      monitorId = raw;
      continue;
    }
    if (arg === "--user-id" || arg.startsWith("--user-id=")) {
      const [raw, next] = requireValue(argv, i, "--user-id");
      i = next;
      if (!uuidSchema.safeParse(raw).success) throw new GrantCliError("INVALID_ARGUMENTS");
      userId = raw;
      continue;
    }
    if (arg === "--url" || arg.startsWith("--url=")) {
      const [raw, next] = requireValue(argv, i, "--url");
      i = next;
      url = raw;
      continue;
    }
    if (arg === "--method" || arg.startsWith("--method=")) {
      const [raw, next] = requireValue(argv, i, "--method");
      i = next;
      const parsed = methodSchema.safeParse(raw);
      if (!parsed.success) throw new GrantCliError("INVALID_ARGUMENTS");
      method = parsed.data;
      continue;
    }
    if (arg === "--addresses" || arg.startsWith("--addresses=")) {
      const [raw, next] = requireValue(argv, i, "--addresses");
      i = next;
      addresses = raw.split(",").map((part) => part.trim()).filter(Boolean);
      continue;
    }
    if (arg === "--approved-by" || arg.startsWith("--approved-by=")) {
      const [raw, next] = requireValue(argv, i, "--approved-by");
      i = next;
      if (!safeText.test(raw)) throw new GrantCliError("INVALID_ARGUMENTS");
      approvedBy = raw.trim();
      continue;
    }
    if (arg === "--expires-at" || arg.startsWith("--expires-at=")) {
      const [raw, next] = requireValue(argv, i, "--expires-at");
      i = next;
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) throw new GrantCliError("INVALID_EXPIRY");
      expiresAt = parsed;
      continue;
    }
    if (arg === "--reason" || arg.startsWith("--reason=")) {
      const [raw, next] = requireValue(argv, i, "--reason");
      i = next;
      if (!safeText.test(raw)) throw new GrantCliError("INVALID_ARGUMENTS");
      reason = raw.trim();
      continue;
    }
    if (arg === "--limit" || arg.startsWith("--limit=")) {
      const [raw, next] = requireValue(argv, i, "--limit");
      i = next;
      if (!/^[1-9]\d{0,2}$/.test(raw)) throw new GrantCliError("INVALID_ARGUMENTS");
      limit = Math.min(200, Number(raw));
      continue;
    }
    throw new GrantCliError("INVALID_ARGUMENTS");
  }

  if (command === "inspect" && !monitorId) {
    throw new GrantCliError("INVALID_ARGUMENTS");
  }
  if (command === "create") {
    if (!monitorId || !userId || !url || !method || !approvedBy) {
      throw new GrantCliError("INVALID_ARGUMENTS");
    }
    if (!dryRun && !confirm) {
      throw new GrantCliError("CONFIRMATION_REQUIRED");
    }
  }
  if (command === "revoke") {
    if (!monitorId) {
      throw new GrantCliError("INVALID_ARGUMENTS");
    }
    if (!dryRun && !confirm) {
      throw new GrantCliError("CONFIRMATION_REQUIRED");
    }
  }

  return {
    command,
    monitorId,
    userId,
    url,
    method,
    addresses,
    approvedBy,
    expiresAt: expiresAt ?? null,
    reason,
    includeRevoked,
    limit,
    confirm,
    dryRun,
  };
}

function validatePublicAddresses(rawAddresses: readonly string[]): string[] {
  if (rawAddresses.length < 1 || rawAddresses.length > MAX_LIVE_ADDRESSES) {
    throw new GrantCliError("DNS_RESOLUTION_FAILED");
  }
  const normalized: string[] = [];
  for (const raw of rawAddresses) {
    const valid = publicAddress(raw);
    if (!valid) {
      throw new GrantCliError("NON_PUBLIC_DNS_ANSWER");
    }
    if (!normalized.includes(valid)) {
      normalized.push(valid);
    }
  }
  if (normalized.length < 1 || normalized.length > MAX_LIVE_ADDRESSES) {
    throw new GrantCliError("NON_PUBLIC_DNS_ANSWER");
  }
  return normalized;
}

async function defaultResolveAddresses(hostname: string): Promise<readonly string[]> {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((entry) => entry.address);
}

function serializeGrant(row: {
  id: string;
  monitorId: string;
  userId: string;
  approvedUrl: string;
  approvedMethod: HttpMethod;
  approvedAddresses: string[];
  approvedBy: string;
  approvedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revocationReason: string | null;
  monitor: {
    userId: string;
    url: string;
    method: HttpMethod;
    isActive: boolean;
    interval: number;
  };
}, nowMs: number) {
  const urlSummary = summarizeUrl(row.approvedUrl);
  const allPublic =
    row.approvedAddresses.length >= 1 &&
    row.approvedAddresses.length <= MAX_LIVE_ADDRESSES &&
    row.approvedAddresses.every((addr) => publicAddress(addr) !== null);
  const expired = row.expiresAt !== null && row.expiresAt.getTime() <= nowMs;
  const bindingValid =
    row.userId === row.monitor.userId &&
    row.approvedUrl === row.monitor.url &&
    row.approvedMethod === row.monitor.method &&
    row.monitor.isActive &&
    row.monitor.interval >= 60 &&
    urlSummary !== null &&
    allPublic;

  return {
    id: row.id,
    monitorId: row.monitorId,
    userId: row.userId,
    hostname: urlSummary?.hostname ?? null,
    path: urlSummary?.path ?? null,
    approvedMethod: row.approvedMethod,
    addressCount: row.approvedAddresses.length,
    addressesAllPublic: allPublic,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt.toISOString(),
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revocationReason: row.revocationReason,
    monitorActive: row.monitor.isActive,
    monitorInterval: row.monitor.interval,
    ownerMatches: row.userId === row.monitor.userId,
    urlMatchesMonitor: row.approvedUrl === row.monitor.url,
    methodMatchesMonitor: row.approvedMethod === row.monitor.method,
    status: row.revokedAt !== null
      ? "REVOKED"
      : expired
        ? "EXPIRED"
        : bindingValid
          ? "ACTIVE"
          : "INVALID_BINDING",
  };
}

export async function runGrantCli(
  argv: readonly string[],
  deps: GrantCliDependencies,
): Promise<Record<string, unknown>> {
  const args = parseGrantCliArgs(argv);
  if (hasUnsafeProxyOrTlsEnv(deps.environment)) {
    throw new GrantCliError("UNSAFE_ENVIRONMENT");
  }

  const databaseUrl = deps.environment.DATABASE_URL;
  if (!deps.prisma && !databaseUrl) {
    throw new GrantCliError("DATABASE_URL_REQUIRED");
  }

  const prisma = deps.prisma ?? new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const ownsPrisma = !deps.prisma;
  const now = deps.now ?? (() => new Date());
  const resolveAddresses = deps.resolveAddresses ?? defaultResolveAddresses;
  const emit = deps.stdout ?? ((line: string) => console.log(line));

  try {
    if (ownsPrisma) {
      await prisma.$connect();
    }

    const nowDate = now();
    const nowMs = nowDate.getTime();
    let payload: Record<string, unknown>;

    if (args.command === "list") {
      const rows = await boundedTransaction(
        prisma,
        (tx) =>
          tx.monitoringGrant.findMany({
            where: {
              ...(args.monitorId ? { monitorId: args.monitorId } : {}),
              ...(args.includeRevoked ? {} : { revokedAt: null }),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: args.limit,
            select: {
              id: true,
              monitorId: true,
              userId: true,
              approvedUrl: true,
              approvedMethod: true,
              approvedAddresses: true,
              approvedBy: true,
              approvedAt: true,
              expiresAt: true,
              revokedAt: true,
              revocationReason: true,
              monitor: {
                select: {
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
      payload = {
        command: "list",
        count: rows.length,
        grants: rows.map((row) => serializeGrant(row, nowMs)),
      };
    } else if (args.command === "inspect") {
      const rows = await boundedTransaction(
        prisma,
        (tx) =>
          tx.monitoringGrant.findMany({
            where: { monitorId: args.monitorId! },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 25,
            select: {
              id: true,
              monitorId: true,
              userId: true,
              approvedUrl: true,
              approvedMethod: true,
              approvedAddresses: true,
              approvedBy: true,
              approvedAt: true,
              expiresAt: true,
              revokedAt: true,
              revocationReason: true,
              monitor: {
                select: {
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
      if (rows.length === 0) {
        throw new GrantCliError("GRANT_NOT_FOUND");
      }
      payload = {
        command: "inspect",
        monitorId: args.monitorId,
        grants: rows.map((row) => serializeGrant(row, nowMs)),
      };
    } else if (args.command === "create") {
      const parsedUrl = endpointUrl(args.url!);
      if (!parsedUrl) {
        throw new GrantCliError("INVALID_DESTINATION");
      }
      if (args.expiresAt && args.expiresAt.getTime() <= nowMs) {
        throw new GrantCliError("INVALID_EXPIRY");
      }

      // Fresh DNS validation (or explicit operator-pinned addresses) must be strictly public unicast.
      let rawAddresses: readonly string[];
      if (args.addresses) {
        rawAddresses = args.addresses;
      } else {
        try {
          rawAddresses = await resolveAddresses(parsedUrl.hostname);
        } catch {
          throw new GrantCliError("DNS_RESOLUTION_FAILED");
        }
      }
      const validatedAddresses = validatePublicAddresses(rawAddresses);

      if (args.dryRun) {
        const monitor = await boundedTransaction(
          prisma,
          (tx) =>
            tx.monitor.findFirst({
              where: {
                id: args.monitorId!,
                userId: args.userId!,
                url: args.url!,
                method: args.method!,
                isActive: true,
              },
              select: { id: true, interval: true },
            }),
          Prisma.TransactionIsolationLevel.ReadCommitted,
        );
        if (!monitor || monitor.interval < 60) {
          throw new GrantCliError("MONITOR_NOT_FOUND");
        }
        payload = {
          command: "create",
          dryRun: true,
          monitorId: args.monitorId,
          userId: args.userId,
          hostname: parsedUrl.hostname,
          path: parsedUrl.pathname,
          approvedMethod: args.method,
          addressCount: validatedAddresses.length,
          addressesAllPublic: true,
          approvedBy: args.approvedBy,
          expiresAt: args.expiresAt ? args.expiresAt.toISOString() : null,
        };
      } else {
        try {
          const created = await createOperatorGrant(prisma, {
            monitorId: args.monitorId!,
            userId: args.userId!,
            approvedUrl: args.url!,
            approvedMethod: args.method!,
            approvedAddresses: validatedAddresses,
            approvedBy: args.approvedBy!,
            expiresAt: args.expiresAt,
          });
          payload = {
            command: "create",
            dryRun: false,
            id: created.id,
            monitorId: created.monitorId,
            userId: args.userId,
            hostname: parsedUrl.hostname,
            path: parsedUrl.pathname,
            approvedMethod: args.method,
            addressCount: validatedAddresses.length,
            addressesAllPublic: true,
            approvedBy: args.approvedBy,
            expiresAt: args.expiresAt ? args.expiresAt.toISOString() : null,
          };
        } catch (error) {
          if (error instanceof GrantValidationError) {
            throw new GrantCliError(
              error.code === "MONITOR_NOT_FOUND" ? "MONITOR_NOT_FOUND" : "GRANT_INVALID",
            );
          }
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === "P2002"
          ) {
            throw new GrantCliError("GRANT_ALREADY_EXISTS");
          }
          throw error;
        }
      }
    } else {
      if (args.dryRun) {
        const existing = await boundedTransaction(
          prisma,
          (tx) =>
            tx.monitoringGrant.findFirst({
              where: { monitorId: args.monitorId!, revokedAt: null },
              select: { id: true },
            }),
          Prisma.TransactionIsolationLevel.ReadCommitted,
        );
        payload = {
          command: "revoke",
          dryRun: true,
          monitorId: args.monitorId,
          wouldRevoke: existing !== null,
          reason: args.reason ?? "OPERATOR_REVOKED",
        };
      } else {
        const revoked = await revokeOperatorGrant(
          prisma,
          args.monitorId!,
          args.reason ?? "OPERATOR_REVOKED",
        );
        payload = {
          command: "revoke",
          dryRun: false,
          monitorId: args.monitorId,
          revoked,
          reason: args.reason ?? "OPERATOR_REVOKED",
        };
      }
    }

    emit(JSON.stringify(payload));
    return payload;
  } finally {
    if (ownsPrisma) {
      await prisma.$disconnect().catch(() => undefined);
    }
  }
}

if (require.main === module) {
  void runGrantCli(process.argv.slice(2), { environment: process.env }).catch((error: unknown) => {
    const code = error instanceof GrantCliError ? error.code : "GRANT_CLI_FAILED";
    console.error(JSON.stringify({ success: false, code }));
    process.exitCode = 1;
  });
}
