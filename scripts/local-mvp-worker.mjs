import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const FORBIDDEN_SCHEMAS = new Set([
  "public",
  "day08_manual_qa",
  "live_mvp_qa",
  "demo_mvp_qa",
  "day10_review_bdb90049ad4545bd",
]);

const backendDir = path.resolve(process.argv[2] ?? "backend");
const schema = process.env.LOCAL_MVP_SCHEMA ?? "nextroapi_local_mvp";
const healthPort = String(Number(process.env.LOCAL_MVP_WORKER_PORT ?? 5090));
const grantRefreshMs = String(Number(process.env.LOCAL_MVP_GRANT_REFRESH_MS ?? 5000));

if (
  !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) ||
  FORBIDDEN_SCHEMAS.has(schema.toLowerCase()) ||
  (schema !== "nextroapi_local_mvp" && !schema.startsWith("local_mvp_demo_"))
) {
  console.error("LOCAL_MVP_SCHEMA_FORBIDDEN");
  process.exit(1);
}

const envPath = path.join(backendDir, ".env");
if (!fs.existsSync(envPath)) {
  console.error("BACKEND_ENV_MISSING");
  process.exit(1);
}

const envFile = {};
for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const idx = trimmed.indexOf("=");
  if (idx < 0) continue;
  let value = trimmed.slice(idx + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  envFile[trimmed.slice(0, idx).trim()] = value;
}

if (!envFile.DATABASE_URL) {
  console.error("BACKEND_ENV_INCOMPLETE");
  process.exit(1);
}

const dbUrl = new URL(envFile.DATABASE_URL);
dbUrl.searchParams.set("schema", schema);

// Always launch strictly in --mode simulated; ADR 0004 hard gate blocks gated-live in code.
const workerEntry = path.join(backendDir, "dist", "monitoring", "worker-entrypoint.js");
const child = spawn(
  process.execPath,
  [workerEntry, "--mode", "simulated", "--health-port", healthPort, "--grant-refresh-ms", grantRefreshMs],
  {
    cwd: backendDir,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl.toString(),
    },
    stdio: "inherit",
  },
);

const stop = () => child.kill("SIGTERM");
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
child.on("exit", (code) => process.exit(code ?? 0));
