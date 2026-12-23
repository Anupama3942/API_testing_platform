import { Socket } from "node:net";
import { Client } from "pg";
import type { ClientConfig, QueryResultRow } from "pg";
import { Prisma } from "@prisma/client";

export type ConfirmationQuery = <T extends QueryResultRow>(sql: Prisma.Sql) => Promise<T[]>;
export interface ConfirmationDatabase {
  confirm<T>(identity: string | undefined, read: (query: ConfirmationQuery) => Promise<T>): Promise<T | undefined>;
}

const capacity = 4;
const maximumWaiters = 24;
const waitMs = 500;
const deadlineMs = 1200;

export async function databaseIdentity(query: ConfirmationQuery): Promise<string | undefined> {
  const [row] = await query<{ identity: string | null }>(Prisma.sql`
    SELECT CASE WHEN NOT pg_catalog.pg_is_in_recovery()
      AND pg_catalog.has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE')
      THEN (SELECT pg_catalog.jsonb_build_array(system_identifier::text,
        pg_catalog.date_part('epoch', pg_catalog.pg_postmaster_start_time()),
        pg_catalog.current_database(), current_user, db.oid)::text
        FROM pg_catalog.pg_control_system())
      END AS identity
    FROM pg_catalog.pg_database db WHERE db.datname = pg_catalog.current_database()`);
  return row?.identity ?? undefined;
}

interface Destination {
  client: ClientConfig;
  schema: string;
  allowLocalPlaintext?: boolean;
}

export function createConfirmationDatabase(
  destination: () => Destination | Promise<Destination>,
  verify?: (query: ConfirmationQuery) => Promise<void>,
): ConfirmationDatabase {
  let active = 0;
  const waiters = new Set<() => boolean>();
  function admit(): Promise<boolean> {
    if (active < capacity) {
      active++;
      return Promise.resolve(true);
    }
    if (waiters.size >= maximumWaiters) return Promise.resolve(false);
    return new Promise((resolve) => {
      const deadline = performance.now() + waitMs;
      const grant = () => {
        clearTimeout(timer);
        waiters.delete(grant);
        const ready = performance.now() < deadline;
        resolve(ready);
        return ready;
      };
      const timer = setTimeout(() => {
        waiters.delete(grant);
        resolve(false);
      }, waitMs);
      waiters.add(grant);
    });
  }
  function release(): void {
    for (const grant of waiters) {
      if (grant()) return;
    }
    active--;
  }
  return {
    async confirm(identity, read) {
      if (!identity || !await admit()) return undefined;
      const deadline = performance.now() + deadlineMs;
      try {
        const { client, schema, allowLocalPlaintext } = await destination();
        const check = async (query: ConfirmationQuery) => {
          await verify?.(query);
          if (await databaseIdentity(query) !== identity) return undefined;
          await query(Prisma.sql`
            SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(${schema}), true)`);
          return read(query);
        };
        try {
          return await withConnection(client, deadline, check);
        } catch (error) {
          // The usual local Prisma URL permits a server that explicitly has TLS disabled.
          // Never retry without TLS on a timeout, a certificate error, or a remote connection.
          if (!allowLocalPlaintext || !(error instanceof LocalTlsUnavailable)) throw error;
          return await withConnection({ ...client, ssl: false }, deadline, check);
        }
      } catch {
        // Connection, deadline and proof failures are all inconclusive. Never log driver details.
        return undefined;
      } finally {
        release();
      }
    },
  };
}

class LocalTlsUnavailable extends Error {}

async function withConnection<T>(
  config: ClientConfig, deadline: number, read: (query: ConfirmationQuery) => Promise<T>,
): Promise<T> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new Error("CONFIRMATION_DEADLINE");
  const socket = new Socket();
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const client = new Client({
    ...config, stream: () => socket, connectionTimeoutMillis: Math.min(500, remaining),
    statement_timeout: 900, lock_timeout: 350, idle_in_transaction_session_timeout: deadlineMs,
    options: "-c search_path=pg_catalog", application_name: "monitor-quarantine-confirmation",
    sslnegotiation: "postgres", client_encoding: "UTF8",
  });
  client.on("error", () => socket.destroy());
  const timeout = setTimeout(() => socket.destroy(), remaining);
  try {
    try {
      await client.connect();
    } catch (error) {
      if (error instanceof Error && error.message === "The server does not support SSL connections" &&
          ["127.0.0.1", "::1"].includes(socket.remoteAddress ?? "")) {
        throw new LocalTlsUnavailable();
      }
      throw error;
    }
    // The read after acquiring the writer's fences must get a fresh snapshot.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    const query: ConfirmationQuery = async (sql) => (await client.query(sql.text, sql.values)).rows;
    const result = await read(query);
    await client.query("COMMIT");
    if (performance.now() >= deadline) throw new Error("CONFIRMATION_DEADLINE");
    return result;
  } finally {
    clearTimeout(timeout);
    socket.destroy();
    await closed;
  }
}

export function ordinaryConfirmationDatabase(databaseUrl: string | undefined): ConfirmationDatabase {
  return createConfirmationDatabase(() => {
    const url = new URL(databaseUrl ?? "");
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const database = decodeURIComponent(url.pathname.slice(1));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const schema = url.searchParams.get("schema") ?? "public";
    const sslMode = url.searchParams.get("sslmode");
    const compatibleOptions = new Set(["schema", "sslmode", "sslaccept", "connection_limit",
      "pool_timeout", "connect_timeout", "socket_timeout", "application_name"]);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !user || !host || !database || !schema ||
        url.hash || ![null, "disable", "prefer", "require"].includes(sslMode) ||
        ![null, "strict"].includes(url.searchParams.get("sslaccept")) ||
        [...url.searchParams].some(([key]) => !compatibleOptions.has(key) || url.searchParams.getAll(key).length !== 1)) {
      throw new Error("CONFIRMATION_DATABASE_OPTIONS");
    }
    const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
    return {
      client: {
        user, password: () => password, host, port: Number(url.port || 5432), database,
        ssl: sslMode === "disable" ? false : { rejectUnauthorized: true },
      },
      schema,
      allowLocalPlaintext: loopback && (sslMode === null || sslMode === "prefer"),
    };
  });
}
