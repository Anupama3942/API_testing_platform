import { lstat, realpath } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { TransactionDatabase } from "./monitor-transaction";

const socketDirectory = "/run/monitoring-simulation";
const socket = socketDirectory + "/.s.PGSQL.5432";
const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const numericId = z.coerce.number().int().min(1).max(2 ** 31 - 1);
const simulationConfig = z.object({
  SIMULATION_DB_NAME: identifier,
  SIMULATION_DB_ROLE: identifier,
  SIMULATION_DB_PASSWORD: z.string().min(32).max(256),
  SIMULATION_DB_UID: numericId,
  SIMULATION_DB_GID: numericId,
  SIMULATION_DB_CLUSTER_ID: z.string().regex(/^\d{1,20}$/),
  SIMULATION_DB_RUN_ID: z.uuid(),
});

export class SimulationIsolationError extends Error {
  constructor(readonly code: "SIMULATION_ISOLATION_UNVERIFIED" | "SIMULATION_GRANTS_INVALID") {
    super(code);
  }
}

function rejectIsolation(): never {
  throw new SimulationIsolationError("SIMULATION_ISOLATION_UNVERIFIED");
}

async function verifySocket(settings: z.infer<typeof simulationConfig>): Promise<string> {
  if (process.platform !== "linux" || !process.getuid || process.getuid() === 0 ||
      process.getuid() === settings.SIMULATION_DB_UID) rejectIsolation();
  // The provisioner owns the socket directory. No DNS, TCP fallback or application-writable trust store.
  for (const parent of ["/", "/run"]) {
    const directory = await lstat(parent);
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022)) rejectIsolation();
  }
  const directory = await lstat(socketDirectory);
  const endpoint = await lstat(socket, { bigint: true });
  if (await realpath(socket) !== socket || !directory.isDirectory() || !endpoint.isSocket() ||
      directory.uid !== settings.SIMULATION_DB_UID || endpoint.uid !== BigInt(directory.uid) ||
      directory.gid !== settings.SIMULATION_DB_GID || endpoint.gid !== BigInt(directory.gid) ||
      (directory.mode & 0o027) || (endpoint.mode & 0o007n)) rejectIsolation();
  return `${endpoint.dev}:${endpoint.ino}`;
}

export interface SimulationDatabase extends TransactionDatabase {
  close(): Promise<void>;
}

export async function openSimulationDatabase(environment: NodeJS.ProcessEnv): Promise<SimulationDatabase> {
  const config = simulationConfig.safeParse(environment);
  if (!config.success || environment.DATABASE_URL !== undefined || environment.SHADOW_DATABASE_URL !== undefined) {
    rejectIsolation();
  }
  const settings = config.data;
  const password = encodeURIComponent(settings.SIMULATION_DB_PASSWORD);
  const params = new URLSearchParams({
    host: socketDirectory, connection_limit: "4", connect_timeout: "2", pool_timeout: "1",
  });
  const datasourceUrl = `postgresql://${settings.SIMULATION_DB_ROLE}:${password}@localhost/${settings.SIMULATION_DB_NAME}?${params}`;

  const client = new PrismaClient({ datasourceUrl });
  let proofRejected = false;
  let socketIdentity: string | undefined;
  const database: SimulationDatabase = {
    async $transaction(operation, options) {
      if (proofRejected) rejectIsolation();
      try {
        const identity = await verifySocket(settings);
        socketIdentity ??= identity;
        if (socketIdentity !== identity) rejectIsolation();
      } catch {
        proofRejected = true;
        rejectIsolation();
      }
      return client.$transaction(async (tx) => {
        if (proofRejected) rejectIsolation();
        try {
          await verifyConnection(tx);
        } catch {
          proofRejected = true;
          rejectIsolation();
        }
        if (proofRejected) rejectIsolation();
        return operation(tx);
      }, { maxWait: 500, timeout: 1800, ...options });
    },
    close: () => client.$disconnect(),
  };

  try {
    await database.$transaction(async (tx) => {
      // Verify that the additive migration is installed before admitting the worker or HTTP.
      await tx.monitor.findFirst({ select: { statusSource: true } });
      await tx.monitorCheck.findFirst({ select: { source: true } });
    });
    return database;
  } catch {
    await database.close().catch(() => undefined);
    rejectIsolation();
  }

  async function verifyConnection(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`SELECT set_config('statement_timeout', '900ms', true)`;
    const rows = await tx.$queryRaw<{ verified: boolean }[]>`
          SELECT (
            inet_server_addr() IS NULL
            AND control.system_identifier::text = ${settings.SIMULATION_DB_CLUSTER_ID}
            AND current_database() = ${settings.SIMULATION_DB_NAME}
            AND current_user = ${settings.SIMULATION_DB_ROLE}
            AND proof.run_id = ${settings.SIMULATION_DB_RUN_ID}::uuid
            AND proof.cluster_id = control.system_identifier::text
            AND proof.database_name = current_database()
            AND proof.login_role = current_user
            AND proof.expires_at > clock_timestamp()
            AND NOT pg_has_role(current_user, db.datdba, 'MEMBER')
            AND NOT pg_has_role(current_user, marker.relowner, 'MEMBER')
            AND NOT has_schema_privilege(current_user, 'monitoring_isolation', 'CREATE')
            AND NOT has_table_privilege(current_user, marker.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
            AND NOT EXISTS (
              SELECT 1 FROM pg_roles role WHERE
                (role.rolsuper OR role.rolcreaterole OR role.rolcreatedb OR role.rolreplication OR role.rolbypassrls)
                AND pg_has_role(current_user, role.oid, 'MEMBER')
            )
          ) AS verified
          FROM monitoring_isolation.run_proof proof
          CROSS JOIN pg_control_system() control
          JOIN pg_database db ON db.datname = current_database()
          JOIN pg_class marker ON marker.oid = 'monitoring_isolation.run_proof'::regclass
          LIMIT 2`;
    if (rows.length !== 1 || rows[0].verified !== true) rejectIsolation();
  }
}

export async function verifySimulationDatabase(environment: NodeJS.ProcessEnv): Promise<void> {
  const database = await openSimulationDatabase(environment);
  await database.close();
}

export function connectMonitoringDatabase(mode: "off" | "simulated", environment: NodeJS.ProcessEnv) {
  return mode === "off" ? Promise.resolve(undefined) : openSimulationDatabase(environment);
}
