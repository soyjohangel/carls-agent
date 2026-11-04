-- Phase 3.1d: review verdicts and per-child budget shares.
-- Integration must be justified by a persisted, favourable review, not by
-- arrival order or convention. The verdict records who reviewed what, against
-- which criterion, and when.

CREATE TABLE review_verdicts (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  target_task_id TEXT NOT NULL REFERENCES tasks(id),
  reviewer_task_id TEXT NOT NULL REFERENCES tasks(id),
  reviewer_run_id TEXT NOT NULL REFERENCES runs(id),
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  evidence_reviewed TEXT NOT NULL,
  criterion TEXT NOT NULL,
  summary TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- One current verdict per target; a re-review supersedes explicitly.
  UNIQUE (target_task_id)
);

CREATE INDEX review_verdicts_campaign ON review_verdicts(campaign_id);

-- The share granted to each child, persisted so a restart cannot re-derive a
-- different (larger) allowance after the campaign budget was raised.
ALTER TABLE campaign_tasks ADD COLUMN child_budget TEXT;

-- Campaign-level record of children stopped by their own budget share.
ALTER TABLE campaigns ADD COLUMN budget_notes TEXT NOT NULL DEFAULT '[]';
