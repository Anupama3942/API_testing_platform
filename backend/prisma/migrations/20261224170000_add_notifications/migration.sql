-- Day 11: Tenant-isolated in-app notifications tied atomically to incident transitions.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "NotificationEventType" AS ENUM ('INCIDENT_OPENED', 'INCIDENT_RESOLVED');

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "incidentId" UUID NOT NULL,
    "eventType" "NotificationEventType" NOT NULL,
    "source" "CheckSource" NOT NULL DEFAULT 'UNKNOWN',
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notifications_title_bounds_check" CHECK (char_length("title") BETWEEN 1 AND 120),
    CONSTRAINT "notifications_message_bounds_check" CHECK (char_length("message") BETWEEN 1 AND 500),
    CONSTRAINT "notifications_read_after_created_check" CHECK ("readAt" IS NULL OR "readAt" >= "createdAt")
);

-- Exactly one notification per (incidentId, eventType) transition.
CREATE UNIQUE INDEX "notifications_incidentId_eventType_key"
  ON "notifications" ("incidentId", "eventType");

-- Deterministic newest-first pagination and fast unread-count lookups per user.
CREATE INDEX "notifications_userId_createdAt_id_idx"
  ON "notifications" ("userId", "createdAt" DESC, "id" DESC);

CREATE INDEX "notifications_userId_readAt_idx"
  ON "notifications" ("userId", "readAt");

-- Foreign keys enforce cascading cleanup on user, monitor, or incident deletion.
ALTER TABLE "notifications"
  ADD CONSTRAINT "notifications_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "notifications_incidentId_fkey"
    FOREIGN KEY ("incidentId") REFERENCES "incidents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
