-- Run only against the disposable rehearsal database.
\set ON_ERROR_STOP on
\if :verify
BEGIN;
DO $$
BEGIN
  IF (SELECT to_jsonb(u) FROM users u WHERE id = '01000000-0000-4000-8000-000000000001')
       IS DISTINCT FROM (SELECT value FROM provenance_rehearsal.snapshot WHERE entity = 'user')
     OR (SELECT to_jsonb(m) - 'statusSource' FROM monitors m WHERE id = '01000000-0000-4000-8000-000000000002')
       IS DISTINCT FROM (SELECT value FROM provenance_rehearsal.snapshot WHERE entity = 'monitor')
     OR (SELECT to_jsonb(c) - 'source' FROM monitor_checks c WHERE id = '01000000-0000-4000-8000-000000000003')
       IS DISTINCT FROM (SELECT value FROM provenance_rehearsal.snapshot WHERE entity = 'check')
     OR (SELECT to_jsonb(i) FROM incidents i WHERE id = '01000000-0000-4000-8000-000000000004')
       IS DISTINCT FROM (SELECT value FROM provenance_rehearsal.snapshot WHERE entity = 'incident') THEN
    RAISE EXCEPTION 'Legacy rows were changed by the provenance migration';
  END IF;
  IF (SELECT "statusSource" FROM monitors WHERE id = '01000000-0000-4000-8000-000000000002') IS DISTINCT FROM 'UNKNOWN'
     OR (SELECT source FROM monitor_checks WHERE id = '01000000-0000-4000-8000-000000000003') IS DISTINCT FROM 'UNKNOWN' THEN
    RAISE EXCEPTION 'Legacy provenance was not UNKNOWN';
  END IF;
  DELETE FROM users WHERE id = '01000000-0000-4000-8000-000000000001';
  IF EXISTS (SELECT FROM monitors WHERE id = '01000000-0000-4000-8000-000000000002')
     OR EXISTS (SELECT FROM monitor_checks WHERE id = '01000000-0000-4000-8000-000000000003')
     OR EXISTS (SELECT FROM incidents WHERE id = '01000000-0000-4000-8000-000000000004') THEN
    RAISE EXCEPTION 'Ownership cascade did not remove dependent rows';
  END IF;
END $$;
ROLLBACK;
\else
INSERT INTO users (id, name, email, "passwordHash", "createdAt", "updatedAt")
VALUES ('01000000-0000-4000-8000-000000000001', 'Legacy owner', 'demo@example.test', 'fixture-only',
        '2025-01-01 01:02:03.123', '2025-02-02 03:04:05.456');
INSERT INTO monitors (id, "userId", name, url, method, interval, timeout, "expectedStatus", status,
                      "isActive", "createdAt", "updatedAt")
VALUES ('01000000-0000-4000-8000-000000000002', '01000000-0000-4000-8000-000000000001',
        'Local Health API', 'https://fixture.test/health', 'HEAD', 3600, 2500, 204, 'UP',
        false, '2025-01-02 01:02:03.123', '2025-02-03 03:04:05.456');
INSERT INTO monitor_checks (id, "monitorId", status, "statusCode", "responseTime", "checkedAt")
VALUES ('01000000-0000-4000-8000-000000000003', '01000000-0000-4000-8000-000000000002',
        'UP', 204, 26, '2025-02-02 01:02:03.123');
INSERT INTO incidents (id, "monitorId", title, status, "startedAt", "resolvedAt", "createdAt")
VALUES ('01000000-0000-4000-8000-000000000004', '01000000-0000-4000-8000-000000000002',
        'Legacy incident', 'RESOLVED', '2025-02-01 01:02:03.123', '2025-02-01 03:04:05.456', '2025-02-01 01:02:03.123');
CREATE SCHEMA provenance_rehearsal;
CREATE TABLE provenance_rehearsal.snapshot (entity text PRIMARY KEY, value jsonb NOT NULL);
INSERT INTO provenance_rehearsal.snapshot
SELECT 'user', to_jsonb(u) FROM users u WHERE id = '01000000-0000-4000-8000-000000000001' UNION ALL
SELECT 'monitor', to_jsonb(m) FROM monitors m WHERE id = '01000000-0000-4000-8000-000000000002' UNION ALL
SELECT 'check', to_jsonb(c) FROM monitor_checks c WHERE id = '01000000-0000-4000-8000-000000000003' UNION ALL
SELECT 'incident', to_jsonb(i) FROM incidents i WHERE id = '01000000-0000-4000-8000-000000000004';
\endif
