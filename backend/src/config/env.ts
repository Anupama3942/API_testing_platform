import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),

  DATABASE_URL: z.string().min(1).optional(),

  JWT_SECRET: z.string().min(64),

  JWT_EXPIRES_IN: z.enum(["15m", "30m", "1h"]).default("1h"),
  MONITORING_MODE: z.enum(["off", "simulated"], {
    error: (issue) => issue.input === "live" ? "LIVE_MONITORING_UNAVAILABLE" : undefined,
  }).default("off"),
}).refine((settings) => settings.MONITORING_MODE === "simulated" || !!settings.DATABASE_URL, {
  path: ["DATABASE_URL"], message: "An application database is required",
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error(
    "Invalid environment configuration:",
    result.error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    }))
  );

  process.exit(1);
}

export const env = result.data;
