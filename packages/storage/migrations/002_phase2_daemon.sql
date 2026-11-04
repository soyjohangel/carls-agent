-- Phase 2, subphase 2.1: daemon ownership, durable task queue, leases with
-- fencing tokens, supervised processes and a budget ledger.
-- Additive only: no Phase 1 column is dropped or rewritten, so a Phase 1
-- database migrates in place and existing runs remain readable.

-- Durable queue metadata for tasks. Phase 1 stored the whole task as JSON in
-- tasks.data; these columns are the indexed scheduling surface.
ALTER TABLE tasks ADD COLUMN state TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
ALTER TABLE tasks ADD COLUMN not_before INTEGER;
ALTER TABLE tasks ADD COLUMN lease_id TEXT;
ALTER TABLE tasks ADD COLUMN updated_at TEXT;
CREATE INDEX tasks_ready ON tasks(state, not_before, priority);

-- Acyclic dependency edges. A task may only run once every dependency is completed.
CREATE TABLE task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  depends_on TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, depends_on),
  CHECK (task_id <> depends_on)
);
CREATE INDEX task_dependencies_reverse ON task_dependencies(depends_on);

-- Leases carry a monotonically increasing epoch per task. Every worker write
-- must present the current epoch; a stale epoch is rejected (fencing).
CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  worker_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER,
  UNIQUE (task_id, epoch)
);
CREATE INDEX leases_task ON leases(task_id, epoch DESC);
CREATE INDEX leases_expiry ON leases(expires_at) WHERE released_at IS NULL;

-- Supervised OS processes. Identity is (pid, start time, boot id): a PID alone
-- is reusable and must never be signalled on that basis.
CREATE TABLE processes (
  id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL REFERENCES invocations(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  pid INTEGER NOT NULL,
  pgid INTEGER,
  start_ticks TEXT,
  boot_id TEXT,
  command TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting','running','exited','killed','lost','orphaned','reaped')),
  exit_code INTEGER,
  signal TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  ports TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX processes_active ON processes(state) WHERE state IN ('starting','running');
CREATE INDEX processes_invocation ON processes(invocation_id);

-- Effect journal columns on invocations. idempotency_key is stable across
-- retries of the same logical effect; effect_state is the recovery contract.
ALTER TABLE invocations ADD COLUMN effect_state TEXT NOT NULL DEFAULT 'proposed';
ALTER TABLE invocations ADD COLUMN idempotency_key TEXT;
ALTER TABLE invocations ADD COLUMN task_id TEXT;
ALTER TABLE invocations ADD COLUMN effect_class TEXT NOT NULL DEFAULT 'read';
CREATE UNIQUE INDEX invocations_idempotency ON invocations(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Append-only consumption ledger. Estimated and provider-reported usage are
-- recorded separately; unknown price stays NULL and is never coerced to zero.
CREATE TABLE budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  task_id TEXT REFERENCES tasks(id),
  recorded_at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('input_tokens','output_tokens','cached_tokens','tool_calls','wall_ms','disk_bytes')),
  quantity INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('provider-reported','estimated','measured')),
  model TEXT,
  cost_usd REAL
);
CREATE INDEX budget_ledger_run ON budget_ledger(run_id, id);

-- Daemon metadata: one row per state directory, used to detect boot changes.
CREATE TABLE daemon_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
