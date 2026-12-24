-- Day 10: Additive incident lifecycle foundation with strict provenance separation.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "IncidentResolutionReason" AS ENUM ('RECOVERED_BY_CHECK', 'CONFIG_RESET', 'LEGACY_UNKNOWN');

-- AlterTable monitors (tracks configuration reset boundary without altering existing rows)
ALTER TABLE "monitors"
  ADD COLUMN "configResetAt" TIMESTAMP(3);

-- AlterTable incidents (all columns nullable or constant-defaulted for backward compatibility)
ALTER TABLE "incidents"
  ADD COLUMN "source" "CheckSource" NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN "errorCode" TEXT,
  ADD COLUMN "failureCount" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "lastFailedAt" TIMESTAMP(3),
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "openedByCheckId" UUID,
  ADD COLUMN "lastCheckId" UUID,
  ADD COLUMN "resolvedByCheckId" UUID,
  ADD COLUMN "resolutionReason" "IncidentResolutionReason";

-- Foreign keys preserve incident history if checks are pruned later.
ALTER TABLE "incidents"
  ADD CONSTRAINT "incidents_openedByCheckId_fkey"
    FOREIGN KEY ("openedByCheckId") REFERENCES "monitor_checks"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "incidents_lastCheckId_fkey"
    FOREIGN KEY ("lastCheckId") REFERENCES "monitor_checks"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "incidents_resolvedByCheckId_fkey"
    FOREIGN KEY ("resolvedByCheckId") REFERENCES "monitor_checks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Enforce at most one OPEN incident per (monitorId, source).
-- Scoped by source so SIMULATED or UNKNOWN incidents never block or collide with LIVE.
CREATE UNIQUE INDEX "incidents_one_open_per_monitor_source_idx"
  ON "incidents" ("monitorId", "source")
  WHERE "status" = 'OPEN';

-- History and status-filtered pagination indexes.
CREATE INDEX "incidents_monitorId_source_startedAt_id_idx"
  ON "incidents" ("monitorId", "source", "startedAt" DESC, "id" DESC);

CREATE INDEX "incidents_monitorId_source_status_startedAt_id_idx"
  ON "incidents" ("monitorId", "source", "status", "startedAt" DESC, "id" DESC);

-- Database-level consistency constraints.
ALTER TABLE "incidents"
  ADD CONSTRAINT "incidents_status_resolved_at_check" CHECK (
    ("status" = 'OPEN' AND "resolvedAt" IS NULL AND "resolutionReason" IS NULL)
    OR ("status" = 'RESOLVED' AND "resolvedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "incidents_resolved_after_start_check" CHECK (
    "resolvedAt" IS NULL OR "resolvedAt" >= "startedAt"
  ),
  ADD CONSTRAINT "incidents_failure_count_check" CHECK (
    "failureCount" >= 1
  ),
  ADD CONSTRAINT "incidents_error_code_check" CHECK (
    "errorCode" IS NULL OR "errorCode" IN (
      'UNEXPECTED_STATUS',
      'REDIRECT_REFUSED',
      'TIMEOUT',
      'NETWORK_FAILURE',
      'LEGACY_ERROR'
    )
  ),
  ADD CONSTRAINT "incidents_text_bounds_check" CHECK (
    char_length("title") BETWEEN 1 AND 120
    AND ("description" IS NULL OR char_length("description") <= 500)
  );

COMMIT;
