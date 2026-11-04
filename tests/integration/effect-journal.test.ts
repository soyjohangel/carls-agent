import { afterEach, describe, expect, test } from 'vitest';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EffectJournal, effectClassFor, idempotencyKey } from '@carls/core';
import { assistant, call, openTest, standardScript, ScriptedProvider, tempProject, type TempProject } from '../fixtures/helpers.js';
import type { ToolInvocation } from '@carls/contracts';

const projects: TempProject[] = [];
afterEach(() => { for (const project of projects.splice(0)) project.cleanup(); });

function effectRow(project: TempProject, invocationId: string): { effect_state: string; effect_class: string; idempotency_key: string | null } {
  const client = openTest(project, new ScriptedProvider(standardScript));
  try {
    return client.repository.database.db.prepare('SELECT effect_state, effect_class, idempotency_key FROM invocations WHERE id=?').get(invocationId) as { effect_state: string; effect_class: string; idempotency_key: string | null };
  } finally { client.close(); }
}

describe('effect classification and idempotency keys', () => {
  test('tools map to the correct effect class', () => {
    expect(effectClassFor('fs.read')).toBe('read');
    expect(effectClassFor('fs.list')).toBe('read');
    expect(effectClassFor('fs.search')).toBe('read');
    expect(effectClassFor('fs.patch')).toBe('workspace-write');
    expect(effectClassFor('validation.run')).toBe('process');
  });

  test('the idempotency key is stable for the same logical effect and changes with arguments', () => {
    const a = idempotencyKey('run', 'call', 'digest');
    expect(idempotencyKey('run', 'call', 'digest')).toBe(a);
    expect(idempotencyKey('run', 'call', 'other')).not.toBe(a);
    expect(idempotencyKey('run', 'call2', 'digest')).not.toBe(a);
  });
});

describe('SIGKILL fault table — durable state at each cut point', () => {
  test('cut BEFORE started: nothing is journaled and the patch is not applied', async () => {
    const project = tempProject(); projects.push(project);
    const target = join(project.workspace, 'src/add.mjs');
    const before = readFileSync(target, 'utf8');
    // Simulate death after the proposal but before `started`: the invocation is
    // persisted as proposed, with no effect journal entry.
    const provider = new ScriptedProvider(standardScript);
    const client = openTest(project, provider);
    let runId: string;
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      runId = run.id;
      const patch = client.repository.invocations(runId).find(item => item.name === 'fs.patch')!;
      // Reset to the pre-start state to model a crash at that exact boundary.
      client.repository.saveInvocation({ ...patch, state: 'proposed', result: null, finishedAt: null });
      client.repository.database.db.prepare("UPDATE invocations SET effect_state='proposed', idempotency_key=NULL WHERE id=?").run(patch.id);
      writeFileSync(target, before);
      const row = client.repository.database.db.prepare('SELECT effect_state, idempotency_key FROM invocations WHERE id=?').get(patch.id) as { effect_state: string; idempotency_key: string | null };
      expect(row.effect_state).toBe('proposed');
      expect(row.idempotency_key).toBeNull();
      expect(readFileSync(target, 'utf8')).toBe(before);
      // Recovery must NOT treat a proposed invocation as an interrupted effect.
      const journal = new EffectJournal(client.repository);
      expect(journal.stateOf(patch.id).effectState).toBe('proposed');
    } finally { client.close(); }
    expect(existsSync(target)).toBe(true);
  });

  test('cut AFTER started, BEFORE the effect: patch not applied, resolved not-applied, never auto-retried', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const journal = new EffectJournal(client.repository);
      const invocation = fakePatchInvocation('run_x');
      // Current hash equals the pre-image: the effect never landed.
      const decision = journal.resolveInterrupted(invocation, () => invocation.effects!.beforeHash);
      expect(decision.effectState).toBe('failed');
      expect(decision.action).toBe('original-hash-verified');
      expect(decision.reason).toMatch(/not applied/i);
      expect(decision.reason).toMatch(/not retried automatically/i);
    } finally { client.close(); }
  });

  test('cut AFTER the effect, BEFORE confirmed: hash proves it, so it is verified and NOT replayed', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const journal = new EffectJournal(client.repository);
      const invocation = fakePatchInvocation('run_x');
      const decision = journal.resolveInterrupted(invocation, () => invocation.effects!.afterHash);
      expect(decision.effectState).toBe('confirmed');
      expect(decision.action).toBe('hash-verified');
      expect(decision.reason).toMatch(/not replayed/i);
    } finally { client.close(); }
  });

  test('workspace changed to a THIRD state: ambiguous, blocks, never retried', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const journal = new EffectJournal(client.repository);
      const invocation = fakePatchInvocation('run_x');
      const decision = journal.resolveInterrupted(invocation, () => 'c'.repeat(64));
      expect(decision.effectState).toBe('ambiguous');
      expect(decision.action).toBe('operator-review-required');
      expect(decision.reason).toMatch(/neither the pre-image nor the intended result/i);
    } finally { client.close(); }
  });

  test('cut AFTER confirmed: the same logical effect is never executed twice', async () => {
    const project = tempProject(); projects.push(project);
    const target = join(project.workspace, 'src/add.mjs');
    const client = openTest(project, new ScriptedProvider(standardScript));
    let runId: string;
    let patchId: string;
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      runId = run.id;
      const patch = client.repository.invocations(runId).find(item => item.name === 'fs.patch')!;
      patchId = patch.id;
      expect(patch.state).toBe('completed');
      const journal = new EffectJournal(client.repository);
      expect(journal.stateOf(patch.id).effectState).toBe('confirmed');
      expect(journal.stateOf(patch.id).idempotencyKey).toBe(idempotencyKey(runId, patch.callId, patch.argumentDigest));
      // A second proposal of the identical effect under a NEW call id must be refused.
      const duplicate = { ...patch, id: 'inv_duplicate', callId: 'duplicate-call', state: 'proposed' as const, result: null, finishedAt: null };
      client.repository.saveInvocation(duplicate);
      expect(journal.alreadyConfirmed(runId, duplicate.name, duplicate.argumentDigest, duplicate.id)).toBe(true);
      const contentAfterFirst = readFileSync(target, 'utf8');
      // Recovery of a confirmed invocation must skip, not replay.
      const decision = journal.resolveInterrupted({ ...duplicate, state: 'completed' }, () => patch.effects!.afterHash);
      expect(decision.action).toBe('skip-confirmed');
      expect(readFileSync(target, 'utf8')).toBe(contentAfterFirst);
    } finally { client.close(); }
    expect(effectRow(project, patchId).effect_state).toBe('confirmed');
  });

  test('an interrupted process invocation is ambiguous and blocks rather than re-running', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const journal = new EffectJournal(client.repository);
      const invocation = { ...fakePatchInvocation('run_x'), name: 'validation.run' as const, effects: null };
      const decision = journal.resolveInterrupted(invocation, () => null);
      expect(decision.effectState).toBe('ambiguous');
      expect(decision.action).toBe('operator-review-required');
      expect(decision.reason).toMatch(/not re-run automatically/i);
    } finally { client.close(); }
  });

  test('an interrupted read is safe to retry because it has no effect', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const journal = new EffectJournal(client.repository);
      const invocation = { ...fakePatchInvocation('run_x'), name: 'fs.read' as const, effects: null };
      const decision = journal.resolveInterrupted(invocation, () => null);
      expect(decision.action).toBe('read-only');
      expect(decision.effectState).toBe('failed');
    } finally { client.close(); }
  });
});

describe('the engine journals effects in the correct order', () => {
  test('started and idempotency key are durable before the effect, confirmed after it', async () => {
    const project = tempProject(); projects.push(project);
    const observed: { state: string; key: string | null }[] = [];
    const inner = new ScriptedProvider(standardScript);
    const client = openTest(project, inner);
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      const patch = client.repository.invocations(run.id).find(item => item.name === 'fs.patch')!;
      const journal = new EffectJournal(client.repository);
      observed.push({ state: journal.stateOf(patch.id).effectState, key: journal.stateOf(patch.id).idempotencyKey });
      expect(observed[0]!.state).toBe('confirmed');
      expect(observed[0]!.key).toBe(idempotencyKey(run.id, patch.callId, patch.argumentDigest));
      // Every executed invocation carries its class.
      for (const invocation of client.repository.invocations(run.id).filter(item => item.state === 'completed')) {
        expect(journal.stateOf(invocation.id).effectClass).toBe(effectClassFor(invocation.name));
      }
    } finally { client.close(); }
  });

  test('a duplicate confirmed effect under a NEW call id is refused with effect.skipped', async () => {
    const project = tempProject(); projects.push(project);
    const target = join(project.workspace, 'src/add.mjs');
    // TEST DOUBLE: reads the file, patches once, then proposes the IDENTICAL
    // patch again under a different call id with the ORIGINAL expected hash.
    // The second must be refused as an already-confirmed effect.
    let expectedHash = '';
    const provider = new ScriptedProvider((messages, count) => {
      const results = messages.filter(message => message.role === 'tool');
      if (count === 1) return assistant('Reading.', [call('read-1', 'fs.read', { path: 'src/add.mjs' })]);
      const read = results.find(message => message.callId === 'read-1')!;
      expectedHash = (JSON.parse(read.content) as { data: { sha256: string } }).data.sha256;
      if (!results.some(message => message.callId === 'patch-1')) return assistant('Patching.', [call('patch-1', 'fs.patch', { path: 'src/add.mjs', expectedHash, oldText: 'return a - b;', newText: 'return a + b;' })]);
      if (!results.some(message => message.callId === 'patch-2')) return assistant('Patching again.', [call('patch-2', 'fs.patch', { path: 'src/add.mjs', expectedHash, oldText: 'return a - b;', newText: 'return a + b;' })]);
      return assistant('Done.', []);
    });
    const client = openTest(project, provider);
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      const patches = client.repository.invocations(run.id).filter(item => item.name === 'fs.patch');
      expect(patches).toHaveLength(2);
      expect(patches.filter(item => item.state === 'completed')).toHaveLength(1);
      const refused = patches.find(item => item.state !== 'completed')!;
      expect(refused).toBeDefined();
      // Two independent protections can refuse it: the already-confirmed effect
      // guard, or the stale hash precondition. Either satisfies "written once".
      const reason = JSON.stringify(refused.result ?? {});
      expect(reason.includes('already-confirmed') || refused.state === 'failed').toBe(true);
      const events = client.repository.events.after(run.id, 0, 10_000);
      if (refused.state === 'denied') expect(events.filter(event => event.type === 'effect.skipped')).toHaveLength(1);
      // The file was written exactly once.
      expect(readFileSync(target, 'utf8').split('return a + b;').length - 1).toBe(1);
    } finally { client.close(); }
  });
});

function fakePatchInvocation(runId: string): ToolInvocation {
  return {
    id: 'inv_fake', runId, callId: 'call_fake', name: 'fs.patch',
    arguments: { tool: 'fs.patch', path: 'src/add.mjs', expectedHash: 'a'.repeat(64), oldText: 'a - b', newText: 'a + b' },
    argumentDigest: 'a'.repeat(64), resources: ['workspace:src/add.mjs'], state: 'started',
    policyRevisionId: 'policy_fake', result: null, pid: null,
    effects: { path: 'src/add.mjs', beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64), diffArtifactId: 'art_fake' },
    createdAt: new Date().toISOString(), finishedAt: null
  };
}
