-- Least-privilege PostgreSQL role template for NextroAPI.
-- Run as database owner/provisioner AFTER setting real SCRAM passwords via secret manager.
-- Do NOT commit real passwords to Git. Replace placeholders during provisioning only.

-- 1. Migration role (DDL only during release step; never given to runtime containers).
CREATE ROLE nextroapi_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD 'REPLACE_VIA_SECRET_MANAGER_MIGRATOR';

-- 2. Express API runtime role (MONITORING_MODE=off; no DDL, no grant mutation).
CREATE ROLE nextroapi_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD 'REPLACE_VIA_SECRET_MANAGER_API';

-- 3. Dedicated monitoring worker runtime role (least-privilege write surface).
CREATE ROLE nextroapi_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD 'REPLACE_VIA_SECRET_MANAGER_WORKER';

-- 3. Grant migrator schema rights before running `prisma migrate deploy`; grant runtime rights after tables exist.
GRANT USAGE, CREATE ON SCHEMA app TO nextroapi_migrator;
GRANT USAGE ON SCHEMA app TO nextroapi_api, nextroapi_worker;

-- API permissions.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  app.users,
  app.monitors,
  app.notification_preferences
TO nextroapi_api;
GRANT SELECT ON
  app.monitor_checks,
  app.incidents,
  app.notifications,
  app.monitoring_grants
TO nextroapi_api;
GRANT UPDATE ("readAt") ON app.notifications TO nextroapi_api;

-- Worker permissions (no DDL, no user/grant writes, column-scoped monitor status update).
GRANT SELECT ON
  app.users,
  app.monitoring_grants,
  app.notification_preferences
TO nextroapi_worker;
GRANT SELECT ON app.monitors TO nextroapi_worker;
GRANT UPDATE (status, "statusSource", "updatedAt") ON app.monitors TO nextroapi_worker;
GRANT SELECT, INSERT ON app.monitor_checks TO nextroapi_worker;
GRANT SELECT, INSERT, UPDATE ON app.incidents TO nextroapi_worker;
GRANT SELECT, INSERT ON app.notifications TO nextroapi_worker;

-- Explicit hardening: revoke public schema creation where applicable.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
