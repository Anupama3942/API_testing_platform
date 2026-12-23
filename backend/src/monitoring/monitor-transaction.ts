import { Prisma } from "@prisma/client";
import { databaseIdentity } from "./confirmation-database";
import type { ConfirmationDatabase, ConfirmationQuery } from "./confirmation-database";
import { MonitorWriteError } from "./monitor-changes";

type Transaction = Prisma.TransactionClient;
export interface TransactionDatabase {
  $transaction<T>(operation: (tx: Transaction) => Promise<T>, options?: {
    maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel;
  }): Promise<T>;
}
const options = { maxWait: 500, timeout: 1800 };

export function boundedTransaction<T>(
  database: TransactionDatabase, operation: (tx: Transaction) => Promise<T>,
  isolationLevel?: Prisma.TransactionIsolationLevel,
): Promise<T> {
  return database.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('lock_timeout', '350ms', true),
      set_config('statement_timeout', '900ms', true),
      CASE WHEN current_setting('server_version_num')::int >= 170000
        THEN set_config('transaction_timeout', '1600ms', true) ELSE '' END`;
    return operation(tx);
  }, { ...options, isolationLevel });
}

async function lock(query: ConfirmationQuery, key: string, shared = false, wait = false): Promise<boolean> {
  if (wait) {
    try {
      if (shared) {
        await query(Prisma.sql`SELECT 1 FROM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${key}, 0))`);
      } else {
        await query(Prisma.sql`SELECT 1 FROM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`);
      }
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.meta?.code === "55P03") {
        throw new MonitorWriteError("MONITOR_BUSY");
      }
      throw error;
    }
  }
  if (shared) {
    const [row] = await query<{ locked: boolean }>(Prisma.sql`
      SELECT pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtextextended(${key}, 0)) AS locked`);
    return row?.locked === true;
  }
  const [row] = await query<{ locked: boolean }>(Prisma.sql`
    SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0)) AS locked`);
  return row?.locked === true;
}

const monitorKey = (id: string) => `monitor-write:${id.toLowerCase()}`;
const ownerKey = (id: string) => `monitor-owner:${id.toLowerCase()}`;

export async function monitorReadFence(tx: Transaction, ownerId: string, id?: string): Promise<void> {
  const query: ConfirmationQuery = (sql) => tx.$queryRaw(sql);
  const acquired = id ? await lock(query, monitorKey(id), true) : await lock(query, ownerKey(ownerId), false, true);
  if (!acquired) throw new MonitorWriteError("MONITOR_BUSY");
}

interface WriteScope {
  ownerId?: string;
  create?: boolean;
}

async function writeFence(query: ConfirmationQuery, id: string, scope: WriteScope, wait: boolean): Promise<boolean> {
  if (scope.ownerId && !await lock(query, ownerKey(scope.ownerId), !scope.create, wait)) return false;
  return lock(query, monitorKey(id), false, wait);
}

export function confirmMonitorTermination<T>(
  database: ConfirmationDatabase, identity: string | undefined, id: string,
  reconcile: (query: ConfirmationQuery) => Promise<T>,
  scope: WriteScope = {},
): Promise<T | undefined> {
  // The earlier writer acquired the same transaction lock before dispatching any write.
  // Acquiring it again proves that transaction can no longer commit new changes.
  return database.confirm(identity, async (query) => {
    if (!await writeFence(query, id, scope, false)) return undefined;
    return reconcile(query);
  });
}

export async function monitorTransaction<T>(
  database: TransactionDatabase, id: string, coordinated: boolean,
  operation: (tx: Transaction, willWrite: () => void) => Promise<T>,
  settings: WriteScope & {
    signal?: AbortSignal; serializable?: boolean;
    confirmation?: ConfirmationDatabase;
    reconcile?: (query: ConfirmationQuery) => Promise<boolean>;
  } = {},
): Promise<T> {
  let issued = false;
  let identity: string | undefined;
  try {
    return await boundedTransaction(database, async (tx) => {
      const query: ConfirmationQuery = (sql) => tx.$queryRaw(sql);
      if (settings.signal?.aborted || !await writeFence(query, id, settings, !coordinated)) {
        throw new MonitorWriteError("MONITOR_BUSY");
      }
      identity = await databaseIdentity(query);
      return operation(tx, () => {
        if (settings.signal?.aborted) throw new MonitorWriteError("MONITOR_BUSY");
        issued = true;
      });
    }, settings.serializable ? Prisma.TransactionIsolationLevel.Serializable : undefined);
  } catch (error) {
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
    // These database responses establish rollback. Connection and acknowledgement failures do not.
    if (!issued || code === "P2025" || code === "P2034" || code === "P2002") throw error;
    const { confirmation, reconcile } = settings;
    const confirm = confirmation && reconcile
      ? async () => (await confirmMonitorTermination(confirmation, identity, id, reconcile, settings)) === true
      : undefined;
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", confirm, identity);
  }
}
