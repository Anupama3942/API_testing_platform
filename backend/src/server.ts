import { once } from "node:events";
import { createServer } from "node:http";

import app from "./app";
import prisma from "./config/database";
import { env } from "./config/env";
import { createCheckRepository } from "./monitoring/check-repository";
import { simulatedTransport } from "./monitoring/check-runner";
import { systemClock } from "./monitoring/contracts";
import type { Diagnostic } from "./monitoring/contracts";
import { readDestinationPolicy } from "./monitoring/destination-policy";
import { monitorChanges } from "./monitoring/monitor-changes";
import { MonitoringScheduler } from "./monitoring/scheduler";
import { createShutdown } from "./monitoring/shutdown";

function report(category: Diagnostic): void {
  console.warn(`Monitoring: ${category}`);
}

function configureWorker(): MonitoringScheduler | undefined {
  if (env.MONITORING_MODE === "off") return;
  const policy = env.MONITORING_MODE === "simulated" ? readDestinationPolicy(env.MONITORING_GRANTS_JSON) : null;
  if (!policy) {
    report("WORKER_CONFIG_INVALID");
    return;
  }
  return new MonitoringScheduler({
    repository: createCheckRepository(prisma),
    policy,
    transport: simulatedTransport,
    clock: systemClock,
    changes: monitorChanges,
    report,
  });
}

async function startServer(): Promise<void> {
  const server = createServer(app);
  try {
    await prisma.$connect();

    console.log("PostgreSQL database connected");
    const listening = once(server, "listening");
    server.listen(env.PORT, "127.0.0.1");
    await listening;

    const worker = configureWorker();
    const shutdown = createShutdown({
      stopWorker: () => worker?.stop() ?? Promise.resolve(),
      closeHttp: () => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      }),
      forceHttp: () => server.closeAllConnections(),
      disconnect: () => prisma.$disconnect(),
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
  } catch {
    console.error("Server startup failed");
    server.close();
    await prisma.$disconnect().catch(() => report("DISCONNECT_FAILED"));
    process.exitCode = 1;
  }
}

void startServer();
