-- Phase 3.1b: campaign runtime state.
-- Campaigns already exist (003). This adds the lifecycle, the aggregated budget
-- and the wave index used to materialize a coordinator plan. No new queue: child
-- work remains ordinary rows in `tasks`.

ALTER TABLE campaigns ADD COLUMN state TEXT NOT NULL DEFAULT 'planning'
  CHECK (state IN ('planning','active','paused','cancelled','completed','failed'));
ALTER TABLE campaigns ADD COLUMN objective TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN mode TEXT NOT NULL DEFAULT 'plan';
ALTER TABLE campaigns ADD COLUMN budget TEXT NOT NULL DEFAULT '{}';
ALTER TABLE campaigns ADD COLUMN pause_reason TEXT;
ALTER TABLE campaigns ADD COLUMN coordinator_task_id TEXT;
ALTER TABLE campaigns ADD COLUMN updated_at TEXT;

ALTER TABLE campaign_tasks ADD COLUMN wave INTEGER NOT NULL DEFAULT 0 CHECK (wave >= 0);

CREATE INDEX campaigns_state ON campaigns(state);
