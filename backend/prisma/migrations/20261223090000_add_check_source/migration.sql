BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "CheckSource" AS ENUM ('UNKNOWN', 'SIMULATED', 'LIVE');

-- AlterTable
ALTER TABLE "monitors" ADD COLUMN     "statusSource" "CheckSource" NOT NULL DEFAULT 'UNKNOWN';

-- AlterTable
ALTER TABLE "monitor_checks" ADD COLUMN     "source" "CheckSource" NOT NULL DEFAULT 'UNKNOWN';

COMMIT;
