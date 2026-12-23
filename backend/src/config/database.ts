import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type { SimulationDatabase } from "../monitoring/simulation-isolation";
import type { TransactionDatabase } from "../monitoring/monitor-transaction";

const prisma = new PrismaClient();
let simulation: SimulationDatabase | undefined;

export function setSimulationDatabase(database: SimulationDatabase): void {
  simulation = database;
}

export function queryDatabase<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return simulation ? simulation.$transaction(operation) : operation(prisma);
}

export const database: TransactionDatabase = {
  $transaction: (operation, options) => simulation
    ? simulation.$transaction(operation, options)
    : prisma.$transaction(operation, options),
};

export default prisma;
