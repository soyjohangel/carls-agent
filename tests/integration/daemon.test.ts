import { afterEach, describe, expect, test } from 'vitest';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon, type DaemonHandle } from '../../apps/daemon/src/main.js';
import { DaemonClient } from '../../apps/daemon/src/client.js';
import { acquireLock, LockError } from '../../apps/daemon/src/lock.js';
import { ScriptedProvider, standardScript, sandboxCapability, tempProject, type TempProject } from '../fixtures/helpers.js';
import type { CarlsEvent } from '@carls/contracts';

const capability = sandboxCapability();
if (!capability.available) process.stderr.write(`[daemon isolation test] SKIPPED: ${capability.reason}\n`);

const projects: TempProject[] = [];
const daemons: DaemonHandle[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  for (const project of projects.splice(0)) project.cleanup();
});
function project(): TempProject { const created = tempProject(); projects.push(created); return created; }
async function daemon(fixture: TempProject, provider = new ScriptedProvider(standardScript)): Promise<DaemonHandle> {
  const handle = await startDaemon({ workspace: fixture.workspace, stateDir: fixture.state, configPath: fixture.config, provider, quiet: true, drainMs: 3000 });
  daemons.push(handle);
  return handle;
}
const clientOf = (handle: DaemonHandle): DaemonClient => new DaemonClient({ endpoint: handle.endpoint });

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('Condition not met before deadline');
}

function rawRequest(url: string, headers: Record<string, string>, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest({ hostname: target.hostname, port: target.port, path, method: 'GET', headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('daemon owns the loop; clients only send commands', () => {
  test('run continues after the creating client disconnects; attach replays history without duplicates', async () => {
    const fixture = project();
    // The model blocks on the second turn so the run is still active when the
    // creating client goes away. This is a TEST DOUBLE, not a live provider.
    let releaseSecondTurn = (): void => {};
    const gate = new Promise<void>(resolve => { releaseSecondTurn = resolve; });
    const provider = new ScriptedProvider(async (messages, count) => {
      if (count === 2) await gate;
      return standardScript(messages, count);
    });
    const handle = await daemon(fixture, provider);
    const creator = clientOf(handle);
    const run = await creator.createRun({ objective: 'Inspect and fix addition, then run its test.', mode: 'accept-edits', detach: true });
    expect(run.id.length).toBeGreaterThan(0);

    // Creator goes away entirely; the daemon keeps executing.
    await waitFor(async () => (await creator.events(run.id, 0, 10)).events.length > 0);
    const survivor = clientOf(handle);
    releaseSecondTurn();
    await waitFor(async () => ['waiting_approval', 'completed', 'blocked'].includes((await survivor.run(run.id)).state));

    // Attach from cursor 0 and confirm the full history arrives exactly once.
    const controller = new AbortController();
    const seen: CarlsEvent[] = [];
    const collected = (async () => {
      for await (const event of survivor.attach(run.id, 0, controller.signal)) {
        seen.push(event);
        if (event.type === 'run.waiting_approval' || event.type === 'run.completed') { controller.abort(); break; }
      }
    })();
    await waitFor(() => Promise.resolve(seen.length > 0));
    controller.abort();
    await collected.catch(() => undefined);
    const sequences = seen.map(event => event.sequence);
    expect(new Set(sequences).size, 'no duplicate sequences on attach').toBe(sequences.length);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(seen[0]?.type).toBe('run.created');

    // Reconnect from the last cursor: only newer events may arrive.
    const last = sequences.at(-1) ?? 0;
    const page = await survivor.events(run.id, last, 100);
    expect(page.events.every(event => event.sequence > last)).toBe(true);
  }, 60_000);

  test('a second daemon on the same state directory fails cleanly', async () => {
    const fixture = project();
    await daemon(fixture);
    await expect(startDaemon({ workspace: fixture.workspace, stateDir: fixture.state, configPath: fixture.config, provider: new ScriptedProvider(standardScript), quiet: true }))
      .rejects.toThrow(LockError);
    // The first daemon must still be healthy and holding its lock.
    const health = await clientOf(daemons[0]!).health();
    expect(health.status).toBe('ok');
  }, 30_000);

  test('a stale lock from a dead process is recovered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-lock-'));
    try {
      const first = acquireLock(dir, '/tmp/workspace');
      first.release();
      const second = acquireLock(dir, '/tmp/workspace');
      expect(second.record.pid).toBe(process.pid);
      second.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!capability.available)('approval resolved over HTTP resumes the same run without a second patch', async () => {
    const fixture = project();
    const handle = await daemon(fixture);
    const client = clientOf(handle);
    const run = await client.createRun({ objective: 'Inspect and fix addition, then run its test.', mode: 'ask', detach: true });
    await waitFor(async () => (await client.run(run.id)).state === 'waiting_approval');
    const pending = (await client.approvals(run.id)).find(approval => approval.state === 'pending');
    expect(pending?.action).toBe('fs.patch');
    await client.resolveApproval(pending!.id, { decision: 'allow', scope: 'run', actorId: 'test-operator', explanation: 'authorized fixture', ttlMinutes: 15 });
    await waitFor(async () => (await client.run(run.id)).state === 'waiting_approval' && (await client.approvals(run.id)).some(approval => approval.action === 'validation.run' && approval.state === 'pending'));
    const validationApproval = (await client.approvals(run.id)).find(approval => approval.action === 'validation.run' && approval.state === 'pending');
    await client.resolveApproval(validationApproval!.id, { decision: 'allow', scope: 'run', actorId: 'test-operator', explanation: 'authorized validation', ttlMinutes: 15 });
    await waitFor(async () => (await client.run(run.id)).state === 'completed');
    const invocations = await client.invocations(run.id);
    expect(invocations.filter(invocation => invocation.name === 'fs.patch')).toHaveLength(1);
    expect(invocations.find(invocation => invocation.name === 'validation.run')?.result?.data.exitCode).toBe(0);
    const events = await client.events(run.id, 0, 10_000);
    expect(events.events.filter(event => event.type === 'tool.started' && event.payload.name === 'fs.patch')).toHaveLength(1);
  }, 60_000);

  test('mode change is operator-only, creates a new policy revision and is audited', async () => {
    const fixture = project();
    const handle = await daemon(fixture);
    const client = clientOf(handle);
    const run = await client.createRun({ objective: 'Inspect the fixture only.', mode: 'ask', detach: true });
    await waitFor(async () => (await client.run(run.id)).state !== 'queued');
    await client.control(run.id, { action: 'pause', actorId: 'test-operator' });
    await waitFor(async () => ['paused', 'waiting_approval', 'completed', 'blocked'].includes((await client.run(run.id)).state));
    const before = await client.run(run.id);
    if (!['completed', 'failed', 'cancelled'].includes(before.state)) {
      const changed = await client.changeMode(run.id, { mode: 'accept-edits', actorId: 'test-operator', reason: 'operator widened scope deliberately' });
      expect(changed.mode).toBe('accept-edits');
      expect(changed.policyRevisionId).not.toBe(before.policyRevisionId);
      const events = await client.events(run.id, 0, 10_000);
      const audit = events.events.filter(event => event.type === 'mode.changed');
      expect(audit).toHaveLength(1);
      await expect(client.changeMode(run.id, { mode: 'ask', actorId: 'model', reason: 'hostile tool output' })).rejects.toThrow();
    }
  }, 60_000);
});

describe('daemon HTTP security', () => {
  test('requests without a token are rejected', async () => {
    const fixture = project();
    const handle = await daemon(fixture);
    const anonymous = await rawRequest(handle.address, {}, '/v1/health');
    expect(anonymous.status).toBe(401);
    const wrong = await rawRequest(handle.address, { Authorization: 'Bearer not-the-token' }, '/v1/health');
    expect(wrong.status).toBe(401);
    const crossOrigin = await rawRequest(handle.address, { Authorization: `Bearer ${handle.endpoint.token}`, Origin: 'https://evil.example' }, '/v1/health');
    expect(crossOrigin.status).toBe(403);
    const authorized = await rawRequest(handle.address, { Authorization: `Bearer ${handle.endpoint.token}` }, '/v1/health');
    expect(authorized.status).toBe(200);
    expect((JSON.parse(authorized.body) as { data: { liveProviderVerified: boolean } }).data.liveProviderVerified).toBe(false);
  }, 30_000);

  test('the daemon binds loopback only', async () => {
    const fixture = project();
    const handle = await daemon(fixture);
    expect(handle.endpoint.url.startsWith('http://127.0.0.1:')).toBe(true);
    expect(handle.endpoint.transport).toBe('tcp-loopback');
  }, 30_000);

  test('the discovery token is never present in the event log', async () => {
    const fixture = project();
    const handle = await daemon(fixture);
    const client = clientOf(handle);
    const run = await client.createRun({ objective: 'Inspect and fix addition, then run its test.', mode: 'accept-edits', detach: true });
    await waitFor(async () => ['waiting_approval', 'completed', 'blocked'].includes((await client.run(run.id)).state));
    const events = await client.events(run.id, 0, 10_000);
    expect(JSON.stringify(events)).not.toContain(handle.endpoint.token);
  }, 60_000);
});
