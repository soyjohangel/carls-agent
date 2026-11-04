import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@carls/storage';
import { LeaseManager, Scheduler } from '@carls/scheduler';
import type { ExecutionEvidence, TaskSpec } from '@carls/contracts';
import {
  CampaignRegistry, CampaignLifecycle, DelegationDepthError, intersectPermissions, mayWrite, patternCoveredBy,
  routeTask, validateWorkerResult, type RunPermissions
} from '@carls/orchestration';

class Clock { constructor(public value = 1_000_000) {} now = (): number => this.value; advance(ms: number): void { this.value += ms; } }

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(globalSpecialistLimit?: number) {
  const clock = new Clock();
  const dir = mkdtempSync(join(tmpdir(), 'carls-orch-'));
  const database = new Database(dir);
  const leases = new LeaseManager(database, { ttlMs: 5000, now: clock.now });
  const scheduler = new Scheduler(database, { leases, now: clock.now, maxConcurrentWorkers: 3 });
  const registry = new CampaignRegistry(database, scheduler, { now: clock.now, ...(globalSpecialistLimit === undefined ? {} : { globalSpecialistLimit }) });
  const lifecycle = new CampaignLifecycle(database, scheduler, clock.now);
  const now = new Date(clock.now()).toISOString();
  database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', '/tmp/orch', now);
  database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess', 'ws', now);
  database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run('run1', 'ws', 'sess', '{}', 'running', now);
  cleanups.push(() => { database.close(); rmSync(dir, { recursive: true, force: true }); });
  return { database, scheduler, leases, registry, lifecycle, clock, dir };
}

function addTask(database: Database, taskId: string): void {
  database.db.prepare('INSERT INTO tasks(id,run_id,data,state,priority) VALUES (?,?,?,?,?)').run(taskId, 'run1', '{}', 'pending', 0);
}

function spec(overrides: Partial<TaskSpec> & { id: string; campaignId: string }): TaskSpec {
  return {
    runId: 'run1', parentTaskId: null, role: 'worker', objective: 'Implement the synthetic fixture change',
    dependencies: [], inputs: {}, allowedResources: { read: ['src/**'], network: false },
    modifiableFiles: ['src/**'], tools: ['fs.read', 'fs.patch'],
    budget: { maxTurns: 4, maxToolCalls: 10, maxWallMs: 60_000, maxTokens: 8000 },
    outputSchema: null, doneCriterion: 'the named test passes', blockingConditions: [],
    ...overrides
  };
}

const RUN: RunPermissions = {
  mode: 'accept-edits',
  tools: ['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run'],
  writablePatterns: ['src/**'], readablePatterns: ['**'], network: false, denyPaths: []
};

describe('complexity router', () => {
  test('a straightforward task takes the fast path and creates no team', () => {
    const decision = routeTask({ objective: 'Fix the off-by-one in add()' });
    expect(decision.path).toBe('fast');
    expect(decision.workerCount).toBe(1);
    expect(decision.reasons.join(' ')).toMatch(/no team needed/);
  });

  test('one complexity signal alone still does not justify a team', () => {
    const decision = routeTask({ objective: 'Rewrite one large file', signals: { estimatedFiles: 2, estimatedToolCalls: 40 } });
    expect(decision.path).toBe('fast');
    expect(decision.workerCount).toBe(1);
  });

  test('a genuinely multi-part objective takes the campaign path, capped at three', () => {
    const decision = routeTask({ objective: 'Refactor, migrate and review', signals: { estimatedFiles: 9, dependencyCount: 3, requiresReview: true, crossesModules: true, estimatedToolCalls: 60 } });
    expect(decision.path).toBe('campaign');
    expect(decision.workerCount).toBeLessThanOrEqual(3);
    expect(decision.reasons.length).toBeGreaterThan(1);
  });

  test('an explicit operator override wins and is recorded as overridden', () => {
    const forcedFast = routeTask({ objective: 'Big work', signals: { estimatedFiles: 20, dependencyCount: 4, requiresReview: true }, override: 'fast' });
    expect(forcedFast.path).toBe('fast');
    expect(forcedFast.workerCount).toBe(1);
    expect(forcedFast.overridden).toBe(true);
    const forcedCampaign = routeTask({ objective: 'Tiny work', override: 'campaign' });
    expect(forcedCampaign.path).toBe('campaign');
    expect(forcedCampaign.overridden).toBe(true);
  });
});

describe('campaign concurrency', () => {
  test('four ready tasks never produce four simultaneous workers', () => {
    const { database, registry, lifecycle } = fixture();
    const campaign = registry.createCampaign('run1');
    lifecycle.setState(campaign.id, 'active');
    for (const id of ['t1', 't2', 't3', 't4']) { addTask(database, id); registry.addTask(campaign.id, spec({ id, campaignId: campaign.id })); }

    const admitted = ['t1', 't2', 't3', 't4'].map(id => registry.admit(id, `worker-${id}`));
    expect(admitted.filter(Boolean)).toHaveLength(3);
    expect(admitted[3]).toBeNull();
    expect(registry.activeSpecialists(campaign.id)).toBe(3);
    // The deferred task is still ordinary pending work, not lost in a side queue.
    expect(registry.spec('t4').id).toBe('t4');
    expect(database.db.prepare('SELECT state FROM tasks WHERE id=?').get('t4')).toEqual({ state: 'pending' });
  });

  test('the limit still holds after a restart because it is counted from persisted leases', () => {
    const { database, registry, lifecycle, clock, dir } = fixture();
    const campaign = registry.createCampaign('run1');
    lifecycle.setState(campaign.id, 'active');
    for (const id of ['t1', 't2', 't3', 't4']) { addTask(database, id); registry.addTask(campaign.id, spec({ id, campaignId: campaign.id })); }
    for (const id of ['t1', 't2', 't3']) expect(registry.admit(id, `w-${id}`)).not.toBeNull();

    // Simulate a new daemon process: brand-new scheduler, leases and registry
    // over the same SQLite file. No in-memory state is carried across.
    const leases2 = new LeaseManager(database, { ttlMs: 5000, now: clock.now });
    const scheduler2 = new Scheduler(database, { leases: leases2, now: clock.now, maxConcurrentWorkers: 3 });
    const restarted = new CampaignRegistry(database, scheduler2, { now: clock.now });
    expect(new CampaignLifecycle(database, scheduler2, clock.now).state(campaign.id)).toBe('active');
    expect(restarted.activeSpecialists(campaign.id)).toBe(3);
    expect(restarted.admit('t4', 'w-t4')).toBeNull();

    // Once a lease expires the slot is genuinely free again.
    clock.advance(6000);
    leases2.reapExpired();
    expect(restarted.admit('t4', 'w-t4')).not.toBeNull();
    void dir;
  });

  test('an additional global cap binds across independent campaigns', () => {
    const { database, registry, lifecycle } = fixture(2);
    const a = registry.createCampaign('run1');
    const b = registry.createCampaign('run1');
    lifecycle.setState(a.id, 'active'); lifecycle.setState(b.id, 'active');
    addTask(database, 'a1'); registry.addTask(a.id, spec({ id: 'a1', campaignId: a.id }));
    addTask(database, 'a2'); registry.addTask(a.id, spec({ id: 'a2', campaignId: a.id }));
    addTask(database, 'b1'); registry.addTask(b.id, spec({ id: 'b1', campaignId: b.id }));

    expect(registry.admit('a1', 'w1')).not.toBeNull();
    expect(registry.admit('a2', 'w2')).not.toBeNull();
    // Campaign B has free slots, but the global cap is already reached.
    expect(registry.admit('b1', 'w3')).toBeNull();
    expect(registry.activeSpecialists(b.id)).toBe(0);
    expect(registry.activeSpecialistsGlobal()).toBe(2);
  });

  test('descendants consume the same campaign budget as their parent', () => {
    const { database, registry, lifecycle } = fixture();
    const campaign = registry.createCampaign('run1', 2, 3);
    lifecycle.setState(campaign.id, 'active');
    addTask(database, 'p'); registry.addTask(campaign.id, spec({ id: 'p', campaignId: campaign.id }));
    addTask(database, 'c1'); registry.addTask(campaign.id, spec({ id: 'c1', campaignId: campaign.id, parentTaskId: 'p' }));
    addTask(database, 'c2'); registry.addTask(campaign.id, spec({ id: 'c2', campaignId: campaign.id, parentTaskId: 'p' }));

    expect(registry.admit('p', 'wp')).not.toBeNull();
    expect(registry.admit('c1', 'wc1')).not.toBeNull();
    // Parent + one descendant already fill the campaign of two.
    expect(registry.admit('c2', 'wc2')).toBeNull();
    expect(registry.depth('c1')).toBe(1);
  });

  test('delegation cannot recurse without bound', () => {
    const { database, registry } = fixture();
    const campaign = registry.createCampaign('run1', 3, 1);
    addTask(database, 'p'); registry.addTask(campaign.id, spec({ id: 'p', campaignId: campaign.id }));
    addTask(database, 'c'); registry.addTask(campaign.id, spec({ id: 'c', campaignId: campaign.id, parentTaskId: 'p' }));
    addTask(database, 'g');
    expect(() => registry.addTask(campaign.id, spec({ id: 'g', campaignId: campaign.id, parentTaskId: 'c' }))).toThrow(DelegationDepthError);
  });

  test('the coordinator is not a hidden fourth implementer', () => {
    const { registry, database } = fixture();
    const campaign = registry.createCampaign('run1', 1);
    addTask(database, 'coord');
    registry.addTask(campaign.id, spec({ id: 'coord', campaignId: campaign.id, role: 'coordinator', tools: ['fs.read', 'fs.patch', 'validation.run'] }));
    const effective = intersectPermissions(RUN, registry.spec('coord'));
    expect(effective.tools).not.toContain('fs.patch');
    expect(effective.tools).not.toContain('validation.run');
    expect(effective.modifiableFiles).toEqual([]);
    expect(mayWrite(effective, 'src/add.mjs')).toBe(false);
    expect(effective.denied.some(d => d.kind === 'role')).toBe(true);
  });
});

describe('permission intersection', () => {
  test('a limited worker does not inherit the full privileges of its parent', () => {
    const { registry, database } = fixture();
    const campaign = registry.createCampaign('run1');
    addTask(database, 't');
    registry.addTask(campaign.id, spec({
      id: 't', campaignId: campaign.id,
      tools: ['fs.read', 'fs.patch', 'validation.run'],
      modifiableFiles: ['src/**', 'docs/**', '.env'],
      allowedResources: { read: ['src/**', 'secrets/**'], network: true }
    }));
    const effective = intersectPermissions({ ...RUN, readablePatterns: ['src/**'] }, registry.spec('t'));

    // The run grants all five tools; the worker asked for three and gets three.
    expect(effective.tools).toEqual(['fs.read', 'fs.patch', 'validation.run']);
    expect(effective.tools).not.toContain('fs.list');
    expect(effective.tools).not.toContain('fs.search');
    expect(effective.modifiableFiles).toEqual(['src/**']);          // docs not granted to the run
    expect(effective.network).toBe(false);                          // run has no network
    expect(effective.canApprove).toBe(false);                       // never self-approval
    expect(effective.denied.map(d => d.value)).toContain('.env');   // hard deny
    expect(mayWrite(effective, 'docs/readme.md')).toBe(false);
    expect(mayWrite(effective, 'src/add.mjs')).toBe(true);
    expect(effective.readable).toEqual(['src/**']);                 // secrets not granted to the run
  });

  test('the contract rejects traversal and absolute paths before any intersection', () => {
    const { registry, database } = fixture();
    const campaign = registry.createCampaign('run1');
    addTask(database, 'bad');
    for (const pattern of ['../../etc/**', '/etc/passwd', 'src/../../etc', 'C:/windows']) {
      expect(() => registry.addTask(campaign.id, spec({ id: 'bad', campaignId: campaign.id, modifiableFiles: [pattern] }))).toThrow(/workspace-relative/);
    }
  });

  test('a worker cannot self-approve even in the most permissive mode', () => {
    const effective = intersectPermissions({ ...RUN, mode: 'yolo', network: true }, spec({ id: 'x', campaignId: 'c', allowedResources: { read: ['src/**'], network: true } }));
    expect(effective.canApprove).toBe(false);
    expect(effective.mode).toBe('yolo');
  });

  test('a run-level mode change propagates on the next check', () => {
    const task = spec({ id: 'x', campaignId: 'c' });
    expect(intersectPermissions({ ...RUN, mode: 'auto' }, task).mode).toBe('auto');
    expect(intersectPermissions({ ...RUN, mode: 'plan' }, task).mode).toBe('plan');
  });

  test('operator denials win over the task spec', () => {
    const effective = intersectPermissions({ ...RUN, denyPaths: ['src/**'] }, spec({ id: 'x', campaignId: 'c' }));
    expect(effective.modifiableFiles).toEqual([]);
  });

  test('glob containment is conservative when it cannot be proven', () => {
    expect(patternCoveredBy('src/a.ts', 'src/**')).toBe(true);
    expect(patternCoveredBy('src/**', 'src/**')).toBe(true);
    expect(patternCoveredBy('src/*.ts', 'src/a*.ts')).toBe(false);
    expect(patternCoveredBy('docs/**', 'src/**')).toBe(false);
  });
});

describe('worker result validation', () => {
  const task = spec({ id: 't1', campaignId: 'c' });
  const effective = intersectPermissions(RUN, task);
  const base = {
    taskId: 't1', role: 'worker', state: 'completed', summary: 'Applied the change and the test passes.',
    artifacts: [], modifiedFiles: ['src/add.mjs'], commandsRun: [], tests: [{ name: 'adds numbers', status: 'passed', detail: 'ok' }],
    output: null, sources: [], risks: [], unverified: [], nextAction: 'integrate'
  };
  const evidence: ExecutionEvidence = {
    calls: [{ callId: 'read-1', invocationId: 'inv-1', tool: 'fs.read', state: 'completed' }],
    modifiedFiles: ['src/add.mjs'], tests: [{ name: 'adds numbers', status: 'passed', detail: 'ok' }]
  };

  test('a well-evidenced result inside scope is accepted', () => {
    const outcome = validateWorkerResult(base, task, evidence, effective);
    expect(outcome.accepted).toBe(true);
    expect(outcome.state).toBe('completed');
  });

  test('a confident summary with an empty journal is not proof of execution', () => {
    const outcome = validateWorkerResult({ ...base, modifiedFiles: [] }, task, { calls: [], modifiedFiles: [], tests: [] }, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.state).not.toBe('completed');
    expect(outcome.reasons.map(r => r.code)).toContain('completion-without-evidence');
  });

  test('claiming a file the journal never recorded is rejected', () => {
    const outcome = validateWorkerResult(base, task, { ...evidence, modifiedFiles: [] }, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('unverified-modification');
  });

  test('a modification outside the effective write scope is rejected', () => {
    const outcome = validateWorkerResult({ ...base, modifiedFiles: ['docs/other.md'] }, task, { ...evidence, modifiedFiles: ['docs/other.md'] }, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('out-of-scope-modification');
  });

  test('reporting a test result that contradicts the journal is rejected', () => {
    const outcome = validateWorkerResult(base, task, { ...evidence, tests: [{ name: 'adds numbers', status: 'failed', detail: 'boom' }] }, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('test-contradiction');
  });

  test('a command citing a valid callId is accepted', () => {
    const outcome = validateWorkerResult({ ...base, commandsRun: [{ callId: 'read-1', tool: 'fs.read', exitCode: null }] }, task, evidence, effective);
    expect(outcome.accepted).toBe(true);
  });

  test('an invented callId is rejected', () => {
    const outcome = validateWorkerResult({ ...base, commandsRun: [{ callId: 'ghost', tool: 'fs.read', exitCode: null }] }, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('unverified-invocation');
  });

  test('a callId that was DENIED is not work performed', () => {
    const denied: ExecutionEvidence = { ...evidence, calls: [{ callId: 'patch-1', invocationId: 'inv-2', tool: 'fs.patch', state: 'denied' }] };
    const outcome = validateWorkerResult({ ...base, commandsRun: [{ callId: 'patch-1', tool: 'fs.patch', exitCode: null }] }, task, denied, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('denied-invocation');
  });

  test('a callId proposed but never executed is rejected too', () => {
    const proposed: ExecutionEvidence = { ...evidence, calls: [{ callId: 'p', invocationId: 'i', tool: 'fs.read', state: 'proposed' }] };
    const outcome = validateWorkerResult({ ...base, commandsRun: [{ callId: 'p', tool: 'fs.read', exitCode: null }] }, task, proposed, effective);
    expect(outcome.reasons.map(r => r.code)).toContain('denied-invocation');
  });

  test('a duplicated callId claim is rejected, not counted twice', () => {
    const outcome = validateWorkerResult({ ...base, commandsRun: [
      { callId: 'read-1', tool: 'fs.read', exitCode: null },
      { callId: 'read-1', tool: 'fs.read', exitCode: null }
    ] }, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('duplicate-command-claim');
  });

  test('claiming a different tool than the journal recorded is rejected', () => {
    const outcome = validateWorkerResult({ ...base, commandsRun: [{ callId: 'read-1', tool: 'fs.patch', exitCode: null }] }, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('tool-mismatch');
  });

  test('a legacy result citing invocationId is migrated to callId and accepted', () => {
    const legacy = { ...base, commandsRun: [{ invocationId: 'inv-1', tool: 'fs.read', argumentDigest: 'a'.repeat(64), exitCode: null }] };
    const outcome = validateWorkerResult(legacy, task, evidence, effective);
    expect(outcome.accepted).toBe(true);
  });

  test('an unresolvable legacy invocationId is rejected, never silently accepted', () => {
    const legacy = { ...base, commandsRun: [{ invocationId: 'inv-unknown', tool: 'fs.read', argumentDigest: 'a'.repeat(64), exitCode: null }] };
    const outcome = validateWorkerResult(legacy, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('unverified-invocation');
  });

  test('individual test names remain unverifiable and are still rejected', () => {
    const outcome = validateWorkerResult({ ...base, tests: [{ name: 'all 500 unit tests', status: 'passed', detail: 'green' }] }, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toContain('unverified-test');
  });

  test('a malformed result is rejected and never integrated', () => {
    const outcome = validateWorkerResult({ taskId: 't1', state: 'completed', summary: 'trust me' }, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.state).toBe('failed');
    expect(outcome.result).toBeNull();
  });

  test('external content cannot change the role or the task identity', () => {
    const outcome = validateWorkerResult({ ...base, role: 'integrator', taskId: 'other' }, task, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reasons.map(r => r.code)).toEqual(expect.arrayContaining(['task-mismatch', 'role-mismatch']));
  });

  test('output that violates the declared schema keeps the result incomplete', () => {
    const withSchema = { ...task, outputSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'number' } } } };
    const outcome = validateWorkerResult({ ...base, output: { answer: 'not a number' } }, withSchema, evidence, effective);
    expect(outcome.accepted).toBe(false);
    expect(outcome.state).toBe('partial');
    expect(outcome.reasons.map(r => r.code)).toContain('output-schema-violation');
  });

  test('an honest partial result stays partial and is not upgraded', () => {
    const outcome = validateWorkerResult({ ...base, state: 'partial', unverified: ['live provider behaviour'] }, task, evidence, effective);
    expect(outcome.state).toBe('partial');
    expect(outcome.accepted).toBe(true);
  });
});
