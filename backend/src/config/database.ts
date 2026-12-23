import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type { SimulationDatabase } from "../monitoring/simulation-isolation";
import type { TransactionDatabase } from "../monitoring/monitor-transaction";
import { ordinaryConfirmationDatabase } from "../monitoring/confirmation-database";
import type { ConfirmationDatabase } from "../monitoring/confirmation-database";

const prisma = new PrismaClient();
const ordinaryConfirmation = ordinaryConfirmationDatabase(process.env.DATABASE_URL);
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

export const confirmationDatabase: ConfirmationDatabase = {
  confirm: (identity, read) => (simulation ?? ordinaryConfirmation).confirm(identity, read),
};

export default prisma;
