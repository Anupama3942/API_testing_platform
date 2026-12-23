import type { Request, Response } from "express";
import { queryDatabase } from "../config/database";

export const getHealth = (
  req: Request,
  res: Response
): void => {
  res.status(200).json({
    status: "UP",
    service: "API Monitoring Platform",
    version: "0.1.0",
    timestamp: new Date().toISOString(),
  });
};

export const getDatabaseHealth = async (
  req: Request,
  res: Response
): Promise<void> => {
  const startTime = performance.now();

  try {
    await queryDatabase((db) => db.$queryRaw`SELECT 1`);

    const responseTime = Math.round(
      performance.now() - startTime
    );

    res.status(200).json({
      status: "UP",
      database: "PostgreSQL",
      connection: "CONNECTED",
      responseTime,
      unit: "ms",
      timestamp: new Date().toISOString(),
    });
  } catch {
    console.error("Database health check failed");

    res.status(503).json({
      status: "DOWN",
      database: "PostgreSQL",
      connection: "DISCONNECTED",
      timestamp: new Date().toISOString(),
    });
  }
};
