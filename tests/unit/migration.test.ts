import { describe, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from '@carls/storage';

const migrationsDir = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

describe('Phase 1 -> Phase 3 migration', () => {
  test('a Phase 1 database migrates in place and keeps its rows readable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-migrate-'));
    try {
      // Build a genuine Phase 1 database by applying only 001, then insert a run.
      const raw = new DatabaseSync(join(dir, 'carls.sqlite'));
      raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      raw.exec('CREATE TABLE migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
      raw.exec(readFileSync(join(migrationsDir, '001_phase1.sql'), 'utf8'));
      raw.prepare('INSERT INTO migrations(version,applied_at) VALUES (?,?)').run('001_phase1.sql', new Date().toISOString());
      const now = new Date().toISOString();
      raw.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws_legacy', '/tmp/legacy', now);
      raw.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess_legacy', 'ws_legacy', now);
      raw.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run('run_legacy', 'ws_legacy', 'sess_legacy', JSON.stringify({ id: 'run_legacy', objective: 'legacy objective' }), 'completed', now);
      raw.prepare('INSERT INTO tasks(id,run_id,data) VALUES (?,?,?)').run('task_legacy', 'run_legacy', JSON.stringify({ id: 'task_legacy' }));
      raw.prepare('INSERT INTO invocations(id,run_id,call_id,data) VALUES (?,?,?,?)').run('inv_legacy', 'run_legacy', 'call_legacy', JSON.stringify({ id: 'inv_legacy' }));
      raw.close();

      // Opening through Database applies every later migration exactly once.
      const migrated = new Database(dir);
      try {
        const versions = (migrated.db.prepare('SELECT version FROM migrations ORDER BY version').all() as { version: string }[]).map(row => row.version);
        expect(versions).toEqual(['001_phase1.sql', '002_phase2_daemon.sql', '003_phase3_orchestration.sql', '004_phase3_campaign_runtime.sql', '005_phase3_result_gate.sql', '006_phase3_reviews_and_child_budget.sql']);
        expect((migrated.db.prepare('SELECT root FROM workspaces WHERE id=?').get('ws_legacy') as { root: string }).root).toBe('/tmp/legacy');
        expect((migrated.db.prepare('SELECT state FROM runs WHERE id=?').get('run_legacy') as { state: string }).state).toBe('completed');
        // New scheduling columns exist with conservative defaults on legacy rows.
        const task = migrated.db.prepare('SELECT state, attempts, max_attempts FROM tasks WHERE id=?').get('task_legacy') as { state: string; attempts: number; max_attempts: number };
        expect(task).toEqual({ state: 'pending', attempts: 0, max_attempts: 3 });
        const invocation = migrated.db.prepare('SELECT effect_state, effect_class FROM invocations WHERE id=?').get('inv_legacy') as { effect_state: string; effect_class: string };
        expect(invocation).toEqual({ effect_state: 'proposed', effect_class: 'read' });
        for (const table of ['leases', 'processes', 'budget_ledger', 'task_dependencies', 'daemon_meta', 'campaigns', 'campaign_tasks']) {
          expect(migrated.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
        }
      } finally { migrated.close(); }

      // Reopening must be idempotent, not re-apply migrations.
      const reopened = new Database(dir);
      try {
        expect((reopened.db.prepare('SELECT COUNT(*) AS n FROM migrations').get() as { n: number }).n).toBe(6);
        expect((reopened.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n).toBe(1);
      } finally { reopened.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('migration is transactional: a failing statement leaves no partial schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-migrate-fail-'));
    try {
      const database = new Database(dir);
      try {
        expect(() => database.transaction(() => {
          database.db.exec('CREATE TABLE should_not_survive (id TEXT)');
          throw new Error('simulated migration failure');
        })).toThrow('simulated migration failure');
        const found = database.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='should_not_survive'").get();
        expect(found).toBeUndefined();
      } finally { database.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('self-dependency is rejected by the schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-cycle-'));
    try {
      const database = new Database(dir);
      try {
        const now = new Date().toISOString();
        database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', '/tmp/w', now);
        database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('s', 'ws', now);
        database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run('r', 'ws', 's', '{}', 'queued', now);
        database.db.prepare('INSERT INTO tasks(id,run_id,data) VALUES (?,?,?)').run('t', 'r', '{}');
        expect(() => database.db.prepare('INSERT INTO task_dependencies(task_id,depends_on) VALUES (?,?)').run('t', 't')).toThrow();
      } finally { database.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('SQLite connection configuration', () => {
  test('every connection enables WAL, foreign keys and a busy timeout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-pragmas-'));
    try {
      const writer = new Database(dir, { busyTimeoutMs: 4200 });
      const reader = new Database(dir, { readOnly: true, busyTimeoutMs: 1200 });
      try {
        for (const [connection, expectedTimeout] of [[writer, 4200], [reader, 1200]] as const) {
          expect(connection.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
          expect(connection.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
          expect(connection.db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: expectedTimeout });
        }
        expect(writer.db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
        expect(() => reader.transaction(() => undefined)).toThrow(/Read-only/);
      } finally { reader.close(); writer.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('WAL stays bounded across many write transactions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-wal-'));
    try {
      const database = new Database(dir, { walAutoCheckpointPages: 64 });
      try {
        database.db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, payload TEXT)');
        const insert = database.db.prepare('INSERT INTO sample(payload) VALUES (?)');
        const payload = 'x'.repeat(4096);
        for (let index = 0; index < 1500; index++) { database.transaction(() => insert.run(payload)); database.maybeCheckpoint(); }
        const during = database.checkpointWal('PASSIVE');
        // 1500 x 4KiB = ~6MB of logical writes. A bounded WAL must be far smaller.
        expect(during.walBytes).toBeLessThan(4 * 1024 * 1024);
        const final = database.checkpointWal('TRUNCATE');
        expect(final.walBytes).toBeLessThan(128 * 1024);
        expect((database.db.prepare('SELECT COUNT(*) AS n FROM sample').get() as { n: number }).n).toBe(1500);
      } finally { database.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
