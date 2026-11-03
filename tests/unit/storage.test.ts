import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database, Repository, digest } from '@carls/storage';
import { openTest, tempProject, ScriptedProvider, standardScript, type TempProject } from '../fixtures/helpers.js';
const dirs: string[] = []; const projects: TempProject[] = [];
afterEach(() => { for (const p of projects.splice(0)) p.cleanup(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
test('SQLite uses WAL/FULL, versioned migrations are idempotent, and transactions roll back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'carls-db-')); dirs.push(dir);
  const db = new Database(dir);
  expect(db.db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
  expect(db.db.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
  const migrations = db.db.prepare('SELECT version FROM migrations').all();
  expect(migrations.length).toBeGreaterThan(0);
  expect(() => db.transaction(() => { db.db.exec('CREATE TABLE rollback_probe(id INTEGER)'); throw new Error('rollback'); })).toThrow('rollback');
  expect(db.db.prepare("SELECT name FROM sqlite_master WHERE name='rollback_probe'").get()).toBeUndefined();
  db.close();
  const reopened = new Database(dir);
  expect(reopened.db.prepare('SELECT version FROM migrations').all()).toEqual(migrations);
  reopened.close();
});
test('event store assigns monotonic per-run sequences and streams from cursor without duplicates', async () => {
  const p = tempProject(); projects.push(p); const client = openTest(p, new ScriptedProvider(standardScript));
  try {
    const run = client.start({ workspace: p.workspace, objective: 'Events' });
    const events = client.repository.events.after(run.id, 0, 100);
    expect(events.length).toBeGreaterThan(0);
    expect(events.map(e => e.sequence)).toEqual(events.map((_, i) => i + 1));
    const controller = new AbortController(); const received = [];
    setTimeout(() => controller.abort(), 100);
    for await (const event of client.repository.events.stream(run.id, 0, controller.signal)) received.push(event);
    expect(received.map(e => e.eventId)).toEqual(events.map(e => e.eventId));
    expect(client.repository.events.after(run.id, events.at(-1)!.sequence)).toHaveLength(0);
  } finally { client.close(); }
});
test('artifact store verifies content integrity and refuses tampered evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'carls-artifacts-')); dirs.push(dir);
  const db = new Database(dir); const repo = new Repository(db);
  const p = tempProject(); projects.push(p); const client = openTest(p, new ScriptedProvider(standardScript));
  try {
    const run = client.start({ workspace: p.workspace, objective: 'Artifacts' });
    const artifact = client.repository.artifactsFor(run.id)[0]!;
    expect(client.repository.artifacts.read(artifact).length).toBe(artifact.bytes);
    writeFileSync(join(client.repository.database.directory, artifact.relativePath), 'tampered');
    expect(() => client.repository.artifacts.read(artifact)).toThrow('integrity');
    expect(digest('x')).toHaveLength(64);
    void repo;
  } finally { client.close(); db.close(); }
});
