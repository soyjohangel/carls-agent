import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../apps/cli/src/main.js';
import { standardScript, ScriptedProvider, openTest, sandboxCapability, tempProject, readText, type TempProject } from '../fixtures/helpers.js';
const capability = sandboxCapability();
if (!capability.available) process.stderr.write(`[vertical tests] SKIPPED: ${capability.reason}\n`);
const projects: TempProject[] = [];
afterEach(() => { for (const project of projects.splice(0)) project.cleanup(); });
function project() { const p = tempProject(); projects.push(p); return p; }

describe('real filesystem + SQLite + sandbox; scripted provider is TEST ONLY', () => {
  test.skipIf(!capability.available)('ASK persists approval, applies real patch, runs real test, resumes same run without replay', async () => {
    const p = project(); const provider = new ScriptedProvider(standardScript); const client = openTest(p, provider);
    try {
      const run = await client.run({ workspace: p.workspace, objective: 'Inspect and fix addition, then run its test.', mode: 'ask' });
      expect(run.state).toBe('waiting_approval');
      expect(readText(p, 'src/add.mjs')).toContain('a - b');
      const approval = client.repository.approvals(run.id).find(a => a.state === 'pending')!;
      expect(approval.action).toBe('fs.patch');
      client.engine.resolveApproval(approval.id, 'allow', 'run', 'local-test-operator', null);
      let result = await client.resume(run.id);
      expect(result.state).toBe('waiting_approval');
      expect(readText(p, 'src/add.mjs')).toContain('a + b');
      const validationApproval = client.repository.approvals(run.id).find(a => a.state === 'pending')!;
      expect(validationApproval.action).toBe('validation.run');
      client.engine.resolveApproval(validationApproval.id, 'allow', 'run', 'local-test-operator', null);
      const callsAfterPatch = provider.calls;
      result = await client.resume(run.id);
      expect(result.state).toBe('completed');
      const patchCount = client.repository.events.after(run.id, 0, 10000).filter(e => e.type === 'tool.started' && e.payload.name === 'fs.patch').length;
      expect(patchCount).toBe(1);
      const validation = client.repository.invocations(run.id).find(i => i.name === 'validation.run')!;
      expect(validation.result?.ok).toBe(true);
      expect(validation.result?.data.exitCode).toBe(0);
      const output = client.repository.artifacts.read(client.repository.artifact(validation.result!.artifactIds[0]!));
      expect(output).toContain('pass 1'); expect(output).toContain('fail 0');
      const before = provider.calls;
      await client.resume(run.id); expect(provider.calls).toBe(before);
      const checkpoint = client.repository.latestCheckpoint(run.id)!;
      expect(checkpoint.manifest.nextAction).toBe('done');
      expect(checkpoint.manifest.messages.filter(m => m.role === 'tool' && m.callId === 'patch')).toHaveLength(1);
      expect(client.repository.events.after(run.id, 0, 10000).filter(e => e.type === 'run.created')).toHaveLength(1);
      expect(provider.calls).toBeGreaterThanOrEqual(callsAfterPatch);
      expect(existsSync(join(p.workspace, '.env'))).toBe(true);
      expect(JSON.stringify(client.repository.events.after(run.id, 0, 10000))).not.toContain('never-read-this');
    } finally { client.close(); }
  });
  test.skipIf(!capability.available)('ACCEPT_EDITS edits ordinary code but still asks for validation', async () => {
    const p = project(); const client = openTest(p, new ScriptedProvider(standardScript));
    try { const run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition', mode: 'accept-edits' }); expect(run.state).toBe('waiting_approval'); expect(readText(p, 'src/add.mjs')).toContain('a + b'); expect(client.repository.approvals(run.id).filter(a => a.action === 'fs.patch')).toHaveLength(0); expect(client.repository.approvals(run.id)[0]?.action).toBe('validation.run'); } finally { client.close(); }
  });
  test('denial is returned to model, never executed or repeatedly re-promoted', async () => {
    const p = project(); const client = openTest(p, new ScriptedProvider(standardScript));
    try { let run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition' }); const approval = client.repository.approvals(run.id)[0]!; client.engine.resolveApproval(approval.id, 'deny', 'once', 'local-test-operator', 'Not authorized'); run = await client.resume(run.id); expect(run.state).toBe('completed'); expect(readText(p, 'src/add.mjs')).toContain('a - b'); expect(client.repository.invocations(run.id).find(i => i.name === 'fs.patch')?.state).toBe('denied'); expect(client.repository.invocations(run.id).some(i => i.name === 'validation.run')).toBe(false); } finally { client.close(); }
  });
  test('external concurrent edit blocks resume instead of overwriting', async () => {
    const p = project(); const client = openTest(p, new ScriptedProvider(standardScript));
    try { const run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition' }); writeFileSync(join(p.workspace, 'src/add.mjs'), 'export const humanEdit = true;\n'); const result = await client.resume(run.id); expect(result.state).toBe('blocked'); expect(readText(p, 'src/add.mjs')).toContain('humanEdit'); } finally { client.close(); }
  });
  test('pause and resume preserve pending tool call and same run identity', async () => {
    const p = project(); const provider = new ScriptedProvider(standardScript); const client = openTest(p, provider);
    try { let run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition', mode: 'accept-edits' }); client.engine.requestControl(run.id, 'pause', 'local-test-operator'); run = await client.resume(run.id); expect(run.state).toBe('paused'); const before = provider.calls; run = await client.resume(run.id); expect(run.state).toBe('waiting_approval'); expect(provider.calls).toBe(before); expect(client.repository.invocations(run.id).some(i => i.name === 'validation.run')).toBe(true); } finally { client.close(); }
  });
  test('CLI headless emits NDJSON, exits 2 for approval and control CLI resolves without credentials', async () => {
    const p = project(); const provider = new ScriptedProvider(standardScript); const lines: string[] = []; const errors: string[] = [];
    const args = ['run', 'Fix and test addition', '--workspace', p.workspace, '--state-dir', p.state, '--config', p.config, '--json', '--non-interactive', '--no-color'];
    const code = await main(args, { stdout: s => lines.push(s), stderr: s => errors.push(s) }, { provider });
    expect(code).toBe(2);
    // Phase 2: with --json every line is one JSON value. Event lines carry a
    // `type`; the final summary is a versioned envelope with `apiVersion`.
    const parsed = lines.join('').trim().split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line) as { type?: string; apiVersion?: number });
    const events = parsed.filter(value => value.type !== undefined);
    expect(events.some(e => e.type === 'approval.requested')).toBe(true);
    const summary = parsed.at(-1) as { apiVersion: number; ok: boolean; data: { runId: string; state: string } };
    expect(summary.apiVersion).toBe(1); expect(summary.ok).toBe(true);
    const result = summary.data; expect(result.state).toBe('waiting_approval');
    const output: string[] = [];
    expect(await main(['status', result.runId, '--workspace', p.workspace, '--state-dir', p.state, '--config', p.config, '--json'], { stdout: s => output.push(s), stderr: s => errors.push(s) }, { provider })).toBe(0);
    expect((JSON.parse(output.join('')) as { data: { id: string } }).data.id).toBe(result.runId);
  });
});
