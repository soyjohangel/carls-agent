-- Phase 3.1: campaign membership and worker admission.
-- Specialists are ordinary rows in `tasks`; this table only records which
-- campaign a task belongs to and how deep it sits in the delegation tree.
-- Concurrency is counted from the existing `leases` table, so limits survive a
-- daemon restart without any in-memory queue.

CREATE TABLE campaigns (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  worker_limit INTEGER NOT NULL DEFAULT 3 CHECK (worker_limit BETWEEN 1 AND 3),
  max_depth INTEGER NOT NULL DEFAULT 2 CHECK (max_depth BETWEEN 0 AND 8),
  created_at TEXT NOT NULL
);

CREATE TABLE campaign_tasks (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  role TEXT NOT NULL CHECK (role IN ('coordinator','worker','reviewer','integrator')),
  depth INTEGER NOT NULL CHECK (depth >= 0),
  spec TEXT NOT NULL
);

CREATE INDEX campaign_tasks_campaign ON campaign_tasks(campaign_id);
