-- Phase 3.1c: persist the child result and its validation verdict.
-- A rejected result must remain inspectable after a restart: "not integrated"
-- has to be a durable fact, not a log line that scrolls away.

ALTER TABLE campaign_tasks ADD COLUMN result TEXT;
ALTER TABLE campaign_tasks ADD COLUMN validation TEXT;
