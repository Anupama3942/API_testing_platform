import { lstat, realpath } from "node:fs/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import { DatabaseError } from "pg";
import { z } from "zod";
import { createConfirmationDatabase } from "./confirmation-database";
import type { ConfirmationDatabase, ConfirmationQuery } from "./confirmation-database";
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

export interface SimulationDatabase extends TransactionDatabase, ConfirmationDatabase {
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
  const confirmation = createConfirmationDatabase(async () => {
    await verifyProvisionedSocket();
    return {
      client: {
        host: socketDirectory, port: 5432, ssl: false, database: settings.SIMULATION_DB_NAME,
        user: settings.SIMULATION_DB_ROLE, password: settings.SIMULATION_DB_PASSWORD,
      },
      schema: "public",
    };
  }, async (query) => {
    await verifyProvisionedSocket();
    try {
      await verifyConnection(query);
    } catch (error) {
      // An interrupted connection is inconclusive. A rejected proof or privilege failure is sticky.
      if (error instanceof SimulationIsolationError || (error instanceof DatabaseError &&
          error.code?.startsWith("42"))) proofRejected = true;
      throw error;
    }
    if (proofRejected) rejectIsolation();
  });
  const database: SimulationDatabase = {
    async $transaction(operation, options) {
      await verifyProvisionedSocket();
      return client.$transaction(async (tx) => {
        if (proofRejected) rejectIsolation();
        try {
          await verifyConnection((sql) => tx.$queryRaw(sql));
        } catch {
          proofRejected = true;
          rejectIsolation();
        }
        if (proofRejected) rejectIsolation();
        return operation(tx);
      }, { maxWait: 500, timeout: 1800, ...options });
    },
    async confirm(identity, read) {
      const result = await confirmation.confirm(identity, read);
      return proofRejected ? undefined : result;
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

  async function verifyProvisionedSocket(): Promise<void> {
    if (proofRejected) rejectIsolation();
    try {
      const identity = await verifySocket(settings);
      socketIdentity ??= identity;
      if (socketIdentity !== identity) rejectIsolation();
    } catch {
      proofRejected = true;
      rejectIsolation();
    }
  }

  async function verifyConnection(query: ConfirmationQuery): Promise<void> {
    await query(Prisma.sql`SELECT pg_catalog.set_config('statement_timeout', '900ms', true)`);
    const rows = await query<{ verified: boolean }>(Prisma.sql`
          SELECT (
            pg_catalog.inet_server_addr() IS NULL
            AND control.system_identifier::text = ${settings.SIMULATION_DB_CLUSTER_ID}
            AND pg_catalog.current_database() = ${settings.SIMULATION_DB_NAME}
            AND current_user = ${settings.SIMULATION_DB_ROLE}
            AND proof.run_id = ${settings.SIMULATION_DB_RUN_ID}::uuid
            AND proof.cluster_id = control.system_identifier::text
            AND proof.database_name = pg_catalog.current_database()
            AND proof.login_role = current_user
            AND proof.expires_at > pg_catalog.clock_timestamp()
            AND marker.relkind = 'r'
            AND NOT pg_catalog.pg_has_role(current_user, db.datdba, 'MEMBER')
            AND NOT pg_catalog.pg_has_role(current_user, marker.relowner, 'MEMBER')
            AND NOT pg_catalog.pg_has_role(current_user, namespace.nspowner, 'MEMBER')
            AND NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_roles role
              WHERE pg_catalog.pg_has_role(current_user, role.oid, 'MEMBER')
                AND (
                  role.rolsuper OR role.rolcreaterole OR role.rolcreatedb OR role.rolreplication OR role.rolbypassrls
                  OR role.rolname IN ('pg_write_all_data', 'pg_read_server_files',
                    'pg_write_server_files', 'pg_execute_server_program')
                  OR pg_catalog.has_schema_privilege(role.oid, namespace.oid, 'CREATE')
                  OR pg_catalog.has_table_privilege(role.oid, marker.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
                  OR pg_catalog.has_any_column_privilege(role.oid, marker.oid, 'INSERT,UPDATE')
                )
            )
          ) AS verified
          FROM ONLY monitoring_isolation.run_proof proof
          CROSS JOIN pg_catalog.pg_control_system() control
          JOIN pg_catalog.pg_database db ON db.datname = pg_catalog.current_database()
          JOIN pg_catalog.pg_class marker ON marker.oid = 'monitoring_isolation.run_proof'::pg_catalog.regclass
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = marker.relnamespace
          LIMIT 2`);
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
