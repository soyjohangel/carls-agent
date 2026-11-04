import { afterEach, describe, expect, test } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ASSET_MANIFEST } from '../../scripts/assets.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const daemonEntry = join(repo, 'apps/daemon/dist/main.js');
const node = process.execPath;

/**
 * The rest of the integration suite imports `startDaemon` from SOURCE and runs it
 * in-process, so it can never observe a build that forgot to copy a runtime
 * artifact: source resolves `../migrations/` to the source directory, which is
 * always complete. This file deliberately does the opposite — it spawns the BUILT
 * daemon as a real OS process and inspects the database that process created.
 *
 * If `pnpm build` stops delivering migrations, the daemon here starts against an
 * older schema and these assertions fail. No live model is contacted: the
 * provider is configured without credentials on purpose.
 */
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.pid) {
      child.kill('SIGTERM');
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { if (child.pid) try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture { state: string; workspace: string; config: string; root: string; log: () => string; logs: string[] }

function prepare(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'carls-dist-daemon-'));
  roots.push(root);
  const workspace = join(root, 'project');
  const state = join(root, 'state');
  const config = join(root, 'operator-config.json');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'dist-daemon-test', private: true, type: 'module' }));
  writeFileSync(join(workspace, 'src/add.mjs'), 'export const add = (a, b) => a + b;\n');
  writeFileSync(config, JSON.stringify({
    schemaVersion: 1,
    provider: { model: 'DIST-TEST-NO-CREDENTIALS', baseUrl: 'https://api.openai.com/v1' },
    validation: { executable: node, argv: ['--version'], timeoutMs: 5000, runtimeRoots: [dirname(dirname(node))] }
  }), { mode: 0o600 });
  const logs: string[] = [];
  return { state, workspace, config, root, log: () => logs.join(''), logs };
}

function launch(fixture: Fixture): ChildProcess {
  const sink = fixture.logs;
  const child = spawn(node, [daemonEntry, '--workspace', fixture.workspace, '--state-dir', fixture.state, '--config', fixture.config], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { sink.push(String(chunk)); });
  child.stderr.on('data', chunk => { sink.push(String(chunk)); });
  children.push(child);
  return child;
}

async function endpoint(state: string, log: () => string): Promise<{ url: string; token: string }> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const file = join(state, 'daemon.json');
    if (existsSync(file)) {
      try {
        const info = JSON.parse(readFileSync(file, 'utf8')) as { url: string; token: string };
        const response = await fetch(`${info.url}/v1/health`, { headers: { Authorization: `Bearer ${info.token}` } });
        if (response.status === 200) return info;
      } catch { /* still starting */ }
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`built daemon did not become healthy.\n${log()}`);
}

async function api(info: { url: string; token: string }, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${info.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function schema(state: string): { versions: string[]; tables: string[] } {
  const db = new DatabaseSync(join(state, 'carls.sqlite'), { readOnly: true });
  try {
    return {
      versions: (db.prepare('SELECT version FROM migrations ORDER BY version').all() as { version: string }[]).map(row => row.version),
      tables: (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name)
    };
  } finally { db.close(); }
}

function columns(state: string, table: string): string[] {
  const db = new DatabaseSync(join(state, 'carls.sqlite'), { readOnly: true });
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name);
  } finally { db.close(); }
}

describe('the built daemon runs from dist as a real process', () => {
  test('dist entrypoint exists and the daemon becomes healthy without credentials', async () => {
    expect(existsSync(daemonEntry)).toBe(true);
    const fixture = prepare();
    const child = launch(fixture);
    const info = await endpoint(fixture.state, fixture.log);
    expect(child.exitCode).toBeNull();
    const health = await api(info, '/v1/health');
    expect(health.status).toBe(200);
    const data = health.body['data'] as { liveProviderVerified: boolean };
    expect(data.liveProviderVerified).toBe(false);
  });

  test('the dist process applied EVERY migration, including the newest one', async () => {
    const fixture = prepare();
    launch(fixture);
    await endpoint(fixture.state, fixture.log);
    const group = ASSET_MANIFEST.find(entry => entry.id === 'storage-migrations');
    if (!group) throw new Error('manifest lost the migrations group');
    const expected = readdirSync(join(repo, group.from)).filter(name => name.endsWith('.sql')).sort();
    const observed = schema(fixture.state);
    // This is the assertion a source-imported test can never make.
    expect(observed.versions).toEqual(expected);
    expect(observed.versions.length).toBeGreaterThanOrEqual(6);
  });

  test('the 3.1d schema objects exist in the database the dist process created', async () => {
    const fixture = prepare();
    launch(fixture);
    await endpoint(fixture.state, fixture.log);
    const observed = schema(fixture.state);
    expect(observed.tables).toContain('review_verdicts');
    expect(columns(fixture.state, 'campaign_tasks')).toContain('child_budget');
    expect(columns(fixture.state, 'campaigns')).toContain('budget_notes');
    expect(columns(fixture.state, 'review_verdicts')).toEqual(
      expect.arrayContaining(['target_task_id', 'decision', 'criterion', 'author', 'created_at', 'reviewer_task_id', 'reviewer_run_id'])
    );
  });

  test('the campaign API served by dist exposes the 3.1d fields end to end', async () => {
    const fixture = prepare();
    launch(fixture);
    const info = await endpoint(fixture.state, fixture.log);
    const created = await api(info, '/v1/campaigns', { objective: 'Dist smoke campaign', mode: 'ask', budget: { maxToolCalls: 20 } });
    expect(created.status).toBe(200);
    const started = created.body['data'] as { campaignId: string };
    expect(typeof started.campaignId).toBe('string');
    const fetched = await api(info, `/v1/campaigns/${started.campaignId}`);
    expect(fetched.status).toBe(200);
    const view = fetched.body['data'] as { id: string; reviews: unknown[]; budgetNotes: unknown[] };
    expect(view.id).toBe(started.campaignId);
    expect(Array.isArray(view.reviews)).toBe(true);
    expect(Array.isArray(view.budgetNotes)).toBe(true);

    const tasks = await api(info, `/v1/campaigns/${started.campaignId}/tasks`);
    expect(tasks.status).toBe(200);
    const list = (tasks.body['data'] as { tasks: { role: string; childBudget: unknown }[] }).tasks;
    expect(list.length).toBeGreaterThan(0);
    // The coordinator has no share; the field must still be present in the shape.
    for (const task of list) expect(Object.hasOwn(task, 'childBudget')).toBe(true);
  });

  test('state written by the dist process survives a real restart', async () => {
    const fixture = prepare();
    const first = launch(fixture);
    const info = await endpoint(fixture.state, fixture.log);
    const created = await api(info, '/v1/campaigns', { objective: 'Restart durability from dist', mode: 'ask' });
    const view = { id: (created.body['data'] as { campaignId: string }).campaignId };
    expect(typeof view.id).toBe('string');
    const pidBefore = first.pid;
    first.kill('SIGTERM');
    await new Promise<void>(resolve => first.once('exit', () => resolve()));

    const second = launch(fixture);
    const reopened = await endpoint(fixture.state, fixture.log);
    expect(second.pid).not.toBe(pidBefore);
    const after = await api(reopened, `/v1/campaigns/${view.id}`);
    expect(after.status).toBe(200);
    expect((after.body['data'] as { id: string }).id).toBe(view.id);
    expect(schema(fixture.state).tables).toContain('review_verdicts');
  });
});
