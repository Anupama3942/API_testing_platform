-- Apply only to the independent, disposable PostgreSQL test instance as its provisioner.
\set ON_ERROR_STOP on
\getenv fixture_password SIMULATION_DB_PASSWORD
\getenv fixture_run SIMULATION_DB_RUN_ID
CREATE ROLE phase1_runner LOGIN PASSWORD :'fixture_password';
GRANT EXECUTE ON FUNCTION pg_control_system() TO phase1_runner;
CREATE DATABASE phase1_verified;
CREATE DATABASE phase1_missing;
CREATE DATABASE phase1_expired;
CREATE DATABASE phase1_copied;
CREATE DATABASE phase1_unmigrated;
CREATE DATABASE phase1_reconnect;

\connect phase1_verified
CREATE SCHEMA monitoring_isolation;
CREATE TABLE monitoring_isolation.run_proof (
  run_id uuid PRIMARY KEY, cluster_id text NOT NULL, database_name name NOT NULL,
  login_role name NOT NULL, expires_at timestamptz NOT NULL
);
INSERT INTO monitoring_isolation.run_proof
SELECT :'fixture_run'::uuid, system_identifier::text, current_database(),
       'phase1_runner', now() + interval '10 minutes' FROM pg_control_system();
GRANT USAGE ON SCHEMA monitoring_isolation TO phase1_runner;
GRANT SELECT ON monitoring_isolation.run_proof TO phase1_runner;

\connect phase1_unmigrated
CREATE SCHEMA monitoring_isolation;
CREATE TABLE monitoring_isolation.run_proof (
  run_id uuid PRIMARY KEY, cluster_id text NOT NULL, database_name name NOT NULL,
  login_role name NOT NULL, expires_at timestamptz NOT NULL
);
INSERT INTO monitoring_isolation.run_proof
SELECT :'fixture_run'::uuid, system_identifier::text, current_database(),
       'phase1_runner', now() + interval '10 minutes' FROM pg_control_system();
GRANT USAGE ON SCHEMA monitoring_isolation TO phase1_runner;
GRANT SELECT ON monitoring_isolation.run_proof TO phase1_runner;

\connect phase1_reconnect
CREATE SCHEMA monitoring_isolation;
CREATE TABLE monitoring_isolation.run_proof (
  run_id uuid PRIMARY KEY, cluster_id text NOT NULL, database_name name NOT NULL,
  login_role name NOT NULL, expires_at timestamptz NOT NULL
);
INSERT INTO monitoring_isolation.run_proof
SELECT :'fixture_run'::uuid, system_identifier::text, current_database(),
       'phase1_runner', now() + interval '10 minutes' FROM pg_control_system();
GRANT USAGE ON SCHEMA monitoring_isolation TO phase1_runner;
GRANT SELECT ON monitoring_isolation.run_proof TO phase1_runner;

\connect phase1_expired
CREATE SCHEMA monitoring_isolation;
CREATE TABLE monitoring_isolation.run_proof (
  run_id uuid PRIMARY KEY, cluster_id text NOT NULL, database_name name NOT NULL,
  login_role name NOT NULL, expires_at timestamptz NOT NULL
);
INSERT INTO monitoring_isolation.run_proof
SELECT :'fixture_run'::uuid, system_identifier::text, current_database(),
       'phase1_runner', now() - interval '10 minutes' FROM pg_control_system();
GRANT USAGE ON SCHEMA monitoring_isolation TO phase1_runner;
GRANT SELECT ON monitoring_isolation.run_proof TO phase1_runner;

\connect phase1_copied
CREATE SCHEMA monitoring_isolation;
CREATE TABLE monitoring_isolation.run_proof (
  run_id uuid PRIMARY KEY, cluster_id text NOT NULL, database_name name NOT NULL,
  login_role name NOT NULL, expires_at timestamptz NOT NULL
);
INSERT INTO monitoring_isolation.run_proof
SELECT :'fixture_run'::uuid, system_identifier::text, 'phase1_verified',
       'phase1_runner', now() + interval '10 minutes' FROM pg_control_system();
GRANT USAGE ON SCHEMA monitoring_isolation TO phase1_runner;
GRANT SELECT ON monitoring_isolation.run_proof TO phase1_runner;
