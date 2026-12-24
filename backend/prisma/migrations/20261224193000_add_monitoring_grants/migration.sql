-- Automatic Monitoring Worker Phase 2: persistent operator-approved target grants.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "monitoring_grants" (
    "id" UUID NOT NULL,
    "monitorId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "approvedUrl" TEXT NOT NULL,
    "approvedMethod" "HttpMethod" NOT NULL,
    "approvedAddresses" TEXT[] NOT NULL,
    "approvedBy" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revocationReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "monitoring_grants_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "monitoring_grants_addresses_bounds_check"
      CHECK (cardinality("approvedAddresses") BETWEEN 1 AND 16),
    CONSTRAINT "monitoring_grants_approved_by_bounds_check"
      CHECK (char_length("approvedBy") BETWEEN 1 AND 120),
    CONSTRAINT "monitoring_grants_expiry_check"
      CHECK ("expiresAt" IS NULL OR "expiresAt" > "approvedAt"),
    CONSTRAINT "monitoring_grants_revoked_after_approved_check"
      CHECK ("revokedAt" IS NULL OR "revokedAt" >= "approvedAt"),
    CONSTRAINT "monitoring_grants_revocation_reason_bounds_check"
      CHECK ("revocationReason" IS NULL OR char_length("revocationReason") <= 120)
);

-- At most one active (unrevoked) grant per monitor.
CREATE UNIQUE INDEX "monitoring_grants_one_active_per_monitor_idx"
  ON "monitoring_grants" ("monitorId")
  WHERE "revokedAt" IS NULL;

CREATE INDEX "monitoring_grants_userId_revokedAt_idx"
  ON "monitoring_grants" ("userId", "revokedAt");

CREATE INDEX "monitoring_grants_monitorId_revokedAt_idx"
  ON "monitoring_grants" ("monitorId", "revokedAt");

-- Cascade cleanup when a user or monitor is deleted.
ALTER TABLE "monitoring_grants"
  ADD CONSTRAINT "monitoring_grants_monitorId_fkey"
    FOREIGN KEY ("monitorId") REFERENCES "monitors"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "monitoring_grants_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
