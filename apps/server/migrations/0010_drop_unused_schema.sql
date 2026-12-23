-- Schema that no server code reads or writes.
DROP TABLE IF EXISTS provisioning_steps;
ALTER TABLE agent_runs DROP COLUMN IF EXISTS acknowledged_outline_revision;
ALTER TABLE agent_runs DROP COLUMN IF EXISTS resolved_compute;
