import { Prisma } from "@prisma/client";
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

async function lock(tx: Transaction, id: string): Promise<boolean> {
  const key = `monitor-write:${id.toLowerCase()}`;
  const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
  return row?.locked === true;
}

export function confirmMonitorTermination<T>(
  database: TransactionDatabase, id: string, reconcile: (tx: Transaction) => Promise<T>,
): Promise<T | undefined> {
  // The earlier writer acquired the same transaction lock before dispatching any write.
  // Acquiring it again proves that transaction can no longer commit new changes.
  return boundedTransaction(database, async (tx) => {
    if (!await lock(tx, id)) return undefined;
    return reconcile(tx);
  });
}

export async function monitorTransaction<T>(
  database: TransactionDatabase, id: string, coordinated: boolean,
  operation: (tx: Transaction, willWrite: () => void) => Promise<T>,
  settings: { signal?: AbortSignal; serializable?: boolean } = {},
): Promise<T> {
  let issued = false;
  try {
    return await boundedTransaction(database, async (tx) => {
      if (settings.signal?.aborted || (coordinated && !await lock(tx, id))) {
        throw new MonitorWriteError("MONITOR_BUSY");
      }
      return operation(tx, () => {
        if (settings.signal?.aborted) throw new MonitorWriteError("MONITOR_BUSY");
        issued = true;
      });
    }, settings.serializable ? Prisma.TransactionIsolationLevel.Serializable : undefined);
  } catch (error) {
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
    // These database responses establish rollback. Connection and acknowledgement failures do not.
    if (!issued || code === "P2025" || code === "P2034" || code === "P2002") throw error;
    throw new MonitorWriteError("MONITOR_WRITE_UNCONFIRMED", coordinated
      ? () => confirmMonitorTermination(database, id, async () => true).then((result) => result === true)
      : undefined);
  }
}
