import { afterEach, expect, test } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openTest, tempProject, ScriptedProvider, standardScript, readText, type TempProject } from '../fixtures/helpers.js';
const projects: TempProject[] = [];
afterEach(() => { for (const p of projects.splice(0)) p.cleanup(); });
function project() { const p = tempProject(); projects.push(p); return p; }
test('started patch with verified after-hash is reconciled, not replayed, and drift blocks for review', async () => {
  const p = project(); const provider = new ScriptedProvider(standardScript); let client = openTest(p, provider);
  let run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition' });
  const approval = client.repository.approvals(run.id)[0]!;
  client.engine.resolveApproval(approval.id, 'allow', 'run', 'operator');
  const invocation = client.repository.invocations(run.id).find(i => i.name === 'fs.patch')!;
  writeFileSync(join(p.workspace, 'src/add.mjs'), readText(p, 'src/add.mjs').replace('a - b', 'a + b'));
  client.repository.events.append(run.id, { type: 'tool.started', payload: { invocationId: invocation.id, name: invocation.name, pid: null } });
  client.repository.saveInvocation({ ...invocation, state: 'started' });
  client.close();
  client = openTest(p, provider);
  run = await client.resume(run.id);
  const recovered = client.repository.invocations(run.id).find(i => i.name === 'fs.patch')!;
  expect(recovered.state).toBe('completed');
  expect(recovered.result?.data.recovery).toBe('hash-verified');
  expect(run.state).toBe('blocked');
  const starts = client.repository.events.after(run.id, 0, 10000).filter(e => e.type === 'tool.started' && e.payload.name === 'fs.patch');
  expect(starts).toHaveLength(1);
  client.close();
});
test('ambiguous started validation becomes unknown and blocks resume without automatic replay', async () => {
  const p = project(); const provider = new ScriptedProvider(standardScript); let client = openTest(p, provider);
  let run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition', mode: 'accept-edits' });
  const approval = client.repository.approvals(run.id)[0]!;
  client.engine.resolveApproval(approval.id, 'allow', 'run', 'operator');
  const invocation = client.repository.invocations(run.id).find(i => i.name === 'validation.run')!;
  client.repository.events.append(run.id, { type: 'tool.started', payload: { invocationId: invocation.id, name: invocation.name, pid: null } });
  client.repository.saveInvocation({ ...invocation, state: 'started' });
  client.close();
  client = openTest(p, provider);
  run = await client.resume(run.id);
  expect(run.state).toBe('blocked');
  expect(client.repository.invocations(run.id).find(i => i.name === 'validation.run')?.state).toBe('unknown');
  expect(client.repository.events.after(run.id, 0, 10000).filter(e => e.type === 'tool.started' && e.payload.name === 'validation.run')).toHaveLength(1);
  client.close();
});
test('cancellation during provider streaming is durable and terminal', async () => {
  const p = project();
  const provider = new ScriptedProvider(() => new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error('should have aborted')), 5000); }));
  const client = openTest(p, provider, 1000);
  try {
    const run = client.start({ workspace: p.workspace, objective: 'Cancel me' });
    const execution = client.engine.execute(run.id);
    setTimeout(() => client.engine.requestControl(run.id, 'cancel', 'operator'), 100);
    const result = await execution;
    expect(result.state).toBe('cancelled');
    expect(client.repository.latestCheckpoint(run.id)?.manifest.nextAction).toBe('done');
  } finally { client.close(); }
});
test('expired approval is persisted and cannot be resolved', async () => {
  const p = project(); const client = openTest(p, new ScriptedProvider(standardScript));
  try {
    const run = await client.run({ workspace: p.workspace, objective: 'Fix and test addition' });
    const approval = client.repository.approvals(run.id)[0]!;
    client.repository.saveApproval({ ...approval, expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(() => client.engine.resolveApproval(approval.id, 'allow', 'run', 'operator')).toThrow('expired');
    expect(client.repository.approval(approval.id).state).toBe('expired');
  } finally { client.close(); }
});
test('second engine cannot claim an active run', async () => {
  const p = project();
  const provider = new ScriptedProvider(() => new Promise<never>(() => undefined));
  const client = openTest(p, provider, 1000);
  const second = openTest(p, new ScriptedProvider(standardScript), 1000);
  try {
    const run = client.start({ workspace: p.workspace, objective: 'Long run' });
    const execution = client.engine.execute(run.id);
    await new Promise(resolve => setTimeout(resolve, 50));
    await expect(second.engine.execute(run.id)).rejects.toThrow('owned by another engine');
    client.engine.requestControl(run.id, 'cancel', 'operator');
    await expect(execution).resolves.toMatchObject({ state: 'cancelled' });
  } finally { client.close(); second.close(); }
});
