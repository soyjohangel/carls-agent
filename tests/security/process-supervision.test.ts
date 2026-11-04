import { afterEach, describe, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, Repository } from '@carls/storage';
import { ProcessSupervisor, processAlive, reconcileProcesses } from '@carls/tools';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function setup(): { repository: Repository; supervisor: ProcessSupervisor; workspace: string } {
  const workspace = mkdtempSync(join(tmpdir(), 'carls-proc-'));
  const database = new Database(workspace);
  cleanups.push(() => { database.close(); rmSync(workspace, { recursive: true, force: true }); });
  const repository = new Repository(database);
  const now = new Date().toISOString();
  database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', workspace, now);
  database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess', 'ws', now);
  database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run('run_1', 'ws', 'sess', '{}', 'running', now);
  database.db.prepare("INSERT INTO tasks(id,run_id,data,state) VALUES ('task_1','run_1','{}','running')").run();
  database.db.prepare("INSERT INTO invocations(id,run_id,call_id,data,task_id) VALUES ('inv_1','run_1','call_1','{}','task_1')").run();
  return { repository, supervisor: new ProcessSupervisor(repository), workspace };
}

/** A group leader with a grandchild, so killing only the direct child is insufficient. */
function spawnTree(): { pid: number; grandchildMarker: string; child: ReturnType<typeof spawn> } {
  const marker = join(tmpdir(), `carls-orphan-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`);
  const child = spawn('/bin/sh', ['-c', `sleep 30 & echo $! > ${marker}; wait`], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
  return { pid: child.pid!, grandchildMarker: marker, child };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (predicate()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
  return predicate();
}

describe('process supervision with real processes', () => {
  test('cancellation terminates the whole group including grandchildren, and verifies exit', async () => {
    const { supervisor } = setup();
    const tree = spawnTree();
    const record = supervisor.register({ invocationId: 'inv_1', runId: 'run_1', pid: tree.pid, command: '/bin/sh -c ...' });
    expect(record.bootId).toBeTruthy();
    expect(record.startTicks).toBeTruthy();
    expect(processAlive(tree.pid)).toBe(true);

    const { readFileSync, existsSync } = await import('node:fs');
    // The grandchild must exist BEFORE we terminate, or the race is unwinnable.
    expect(await waitFor(() => existsSync(tree.grandchildMarker) && readFileSync(tree.grandchildMarker, 'utf8').trim().length > 0)).toBe(true);
    const result = await supervisor.terminate(record.id, 300);
    expect(result.verified).toBe(true);
    expect(processAlive(tree.pid)).toBe(false);
    // The grandchild must be gone too, proving a GROUP kill rather than a single PID kill.
    const grandchild = Number(readFileSync(tree.grandchildMarker, 'utf8').trim());
    expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
    expect(await waitFor(() => !processAlive(grandchild))).toBe(true);
    expect(supervisor.get(record.id).state).toBe('killed');
    expect(supervisor.active()).toHaveLength(0);
  });

  test('a finished process cannot be marked finished while streams are open', () => {
    const { supervisor } = setup();
    const tree = spawnTree();
    const record = supervisor.register({ invocationId: 'inv_1', runId: 'run_1', pid: tree.pid, command: 'x' });
    expect(() => supervisor.finish(record.id, { exitCode: 0, signal: null, streamsClosed: false })).toThrow(/streams are still open/);
    const finished = supervisor.finish(record.id, { exitCode: 0, signal: null, streamsClosed: true });
    expect(finished.state).toBe('exited');
    expect(finished.finishedAt).toBeTruthy();
  });

  test('PID reuse is simulated and NO signal is sent to the foreign process', async () => {
    const { repository, supervisor } = setup();
    const tree = spawnTree();
    const record = supervisor.register({ invocationId: 'inv_1', runId: 'run_1', pid: tree.pid, command: 'x' });
    // SIMULATION of PID reuse: the recorded start ticks no longer match the live
    // process. This is exactly what happens when the original exits and the OS
    // reassigns the PID to an unrelated process.
    repository.database.db.prepare('UPDATE processes SET start_ticks=? WHERE id=?').run('999999999999', record.id);
    const result = await supervisor.terminate(record.id, 100);
    expect(result.signalled).toBe(false);
    expect(result.reason).toMatch(/identity no longer matches/i);
    // The (foreign) process must still be alive: we refused to signal it.
    expect(processAlive(tree.pid)).toBe(true);
    expect(supervisor.get(record.id).state).toBe('lost');
  });

  test('reconciliation reaps a proven orphan and reports a lost identity separately', async () => {
    const { repository, supervisor } = setup();
    const runId = 'run_1';
    const orphan = spawnTree();
    const orphanRecord = supervisor.register({ invocationId: 'inv_1', runId, pid: orphan.pid, command: 'orphan' });
    const reused = spawnTree();
    const reusedRecord = supervisor.register({ invocationId: 'inv_1', runId, pid: reused.pid, command: 'reused' });
    repository.database.db.prepare('UPDATE processes SET start_ticks=? WHERE id=?').run('1', reusedRecord.id);

    const { existsSync: markerExists } = await import('node:fs');
    expect(await waitFor(() => markerExists(orphan.grandchildMarker) && markerExists(reused.grandchildMarker))).toBe(true);
    const outcomes = await reconcileProcesses(repository, { policy: 'kill', graceMs: 300 });
    expect(outcomes).toHaveLength(2);
    expect(outcomes.find(item => item.record.id === orphanRecord.id)?.action).toBe('terminated');
    expect(outcomes.find(item => item.record.id === reusedRecord.id)?.action).toBe('lost');
    expect(processAlive(orphan.pid)).toBe(false);
    expect(processAlive(reused.pid)).toBe(true); // never signalled
    const events = repository.events.after(runId, 0, 1000).map(event => event.type);
    expect(events).toContain('process.reaped');
    expect(events).toContain('process.lost');
  });

  test('review policy records orphans without killing them', async () => {
    const { repository, supervisor } = setup();
    const runId = 'run_1';
    const tree = spawnTree();
    const record = supervisor.register({ invocationId: 'inv_1', runId, pid: tree.pid, command: 'review' });
    const outcomes = await reconcileProcesses(repository, { policy: 'review' });
    expect(outcomes[0]!.action).toBe('review');
    expect(processAlive(tree.pid)).toBe(true);
    expect(supervisor.get(record.id).state).toBe('orphaned');
  });

  test('port bookkeeping is persisted for cleanup', () => {
    const { supervisor } = setup();
    const tree = spawnTree();
    const record = supervisor.register({ invocationId: 'inv_1', runId: 'run_1', pid: tree.pid, command: 'serve' });
    supervisor.recordPort(record.id, 4321);
    supervisor.recordPort(record.id, 4321);
    supervisor.recordPort(record.id, 4322);
    expect(supervisor.get(record.id).ports).toEqual([4321, 4322]);
  });
});

describe('output limits and platform reporting', () => {
  test('massive output is truncated for context but preserved in the full artifact', async () => {
    const { BubblewrapBackend } = await import('@carls/sandbox');
    const { tempProject, standardScript, ScriptedProvider } = await import('../fixtures/helpers.js');
    void standardScript; void ScriptedProvider;
    const project = tempProject();
    cleanups.push(() => project.cleanup());
    const backend = new BubblewrapBackend();
    let available = true; let reason = '';
    try { backend.probe(); } catch (error) { available = false; reason = error instanceof Error ? error.message : String(error); }
    if (!available) { process.stderr.write(`[output-limit test] SKIPPED: ${reason}\n`); expect(available).toBe(false); return; }
    const chunks: string[] = [];
    const result = await backend.run(project.workspace, {
      executable: '/bin/sh', argv: ['-c', 'head -c 400000 /dev/zero | tr "\\0" "x"'],
      timeoutMs: 10_000, maxOutputBytes: 8192, cpuSeconds: 5, addressSpaceMb: 512, maxProcesses: 32, runtimeRoots: []
    }, AbortSignal.timeout(15_000), chunk => chunks.push(chunk.text), () => {}, { path: join(project.workspace, 'spool.log'), maxBytes: 1024 * 1024 });
    // The context-facing buffer is bounded...
    expect(result.stdout.length).toBeLessThanOrEqual(8192);
    expect(chunks.join('').length).toBeLessThanOrEqual(8192);
    // ...while the FULL output is spooled to disk for the artifact.
    expect(result.outputTruncated).toBe(true);
    expect(result.totalOutputBytes).toBeGreaterThan(300_000);
    expect(result.spool).not.toBeNull();
    const { readFileSync, statSync } = await import('node:fs');
    expect(statSync(result.spool!.path).size).toBeGreaterThanOrEqual(400_000);
    expect(readFileSync(result.spool!.path, 'utf8').startsWith('xxxx')).toBe(true);
    expect(result.spool!.truncated).toBe(false);
  }, 30_000);

  test('doctor-style supervision reporting never claims unverified isolation', async () => {
    const { supervisionSupport } = await import('@carls/tools');
    const report = supervisionSupport();
    expect(['verified', 'implemented-unverified', 'unsupported']).toContain(report.identity);
    if (process.platform === 'linux') expect(report.identity).toBe('verified');
    if (process.platform === 'win32') { expect(report.identity).toBe('unsupported'); expect(report.note).toMatch(/Windows is explicitly not supported/); }
    if (process.platform === 'darwin') expect(report.identity).toBe('implemented-unverified');
  });
});
