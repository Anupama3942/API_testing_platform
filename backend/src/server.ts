import { once } from "node:events";
import { createServer } from "node:http";

import app from "./app";
import prisma, { setSimulationDatabase } from "./config/database";
import { env } from "./config/env";
import { createCheckRepository } from "./monitoring/check-repository";
import { simulatedTransport } from "./monitoring/check-runner";
import { systemClock } from "./monitoring/contracts";
import type { Diagnostic, Fixture } from "./monitoring/contracts";
import { readDestinationPolicy } from "./monitoring/destination-policy";
import { monitorChanges } from "./monitoring/monitor-changes";
import { MonitoringScheduler } from "./monitoring/scheduler";
import { createShutdown } from "./monitoring/shutdown";
import { connectMonitoringDatabase, SimulationIsolationError } from "./monitoring/simulation-isolation";

function report(category: Diagnostic): void {
  console.warn(`Monitoring: ${category}`);
}

async function startServer(): Promise<void> {
  const server = createServer(app);
  let closeDatabase = () => prisma.$disconnect();
  try {
    const isolated = env.MONITORING_MODE === "simulated"
      ? await connectMonitoringDatabase("simulated", process.env) : undefined;
    let worker: MonitoringScheduler<Fixture> | undefined;
    if (isolated) {
      closeDatabase = isolated.close;
      const policy = readDestinationPolicy(process.env.MONITORING_GRANTS_JSON ?? "");
      if (!policy) throw new SimulationIsolationError("SIMULATION_GRANTS_INVALID");
      setSimulationDatabase(isolated);
      worker = new MonitoringScheduler({
        repository: createCheckRepository(isolated, isolated), policy, transport: simulatedTransport,
        clock: systemClock, changes: monitorChanges, report,
      });
    } else {
      await prisma.$connect();
    }
    monitorChanges.startMutationRecovery();

    console.log("PostgreSQL database connected");
    const listening = once(server, "listening");
    server.listen(env.PORT, "127.0.0.1");
    await listening;

    const shutdown = createShutdown({
      stopMutations: () => monitorChanges.stopMutations(),
      stopWorker: () => worker?.stop() ?? Promise.resolve(),
      closeHttp: () => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      }).then(() => monitorChanges.drainMutations()),
      confirmTransactions: async () => {
        await monitorChanges.reconcile(true);
        return !monitorChanges.hasQuarantine;
      },
      forceHttp: () => server.closeAllConnections(),
      disconnect: closeDatabase,
      report,
    }, systemClock);

    let shutdownRequested = false;
    const handleShutdown = () => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      void shutdown().then((clean) => {
        if (!clean) process.exit(1);
      });
    };

    process.on("SIGINT", handleShutdown);
    process.on("SIGTERM", handleShutdown);
    worker?.start();
    console.log(`Server running on http://127.0.0.1:${env.PORT}`);
  } catch (error) {
    monitorChanges.stopMutations();
    console.error(error instanceof SimulationIsolationError ? error.code : "Server startup failed");
    server.close();
    await closeDatabase().catch(() => report("DISCONNECT_FAILED"));
    process.exitCode = 1;
  }
}

void startServer();
