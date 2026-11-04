import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@carls/storage';
import { LeaseManager, Scheduler } from '@carls/scheduler';
import { CampaignRegistry, CampaignLifecycle, compilePlan, extractPlanJson, PlanError } from '@carls/orchestration';
import type { TaskSpec } from '@carls/contracts';

class Clock { constructor(public value = 1_000_000) {} now = (): number => this.value; advance(ms: number): void { this.value += ms; } }

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const clock = new Clock();
  const dir = mkdtempSync(join(tmpdir(), 'carls-camp-'));
  const database = new Database(dir);
  const leases = new LeaseManager(database, { ttlMs: 5000, now: clock.now });
  const scheduler = new Scheduler(database, { leases, now: clock.now, maxConcurrentWorkers: 3 });
  const registry = new CampaignRegistry(database, scheduler, { now: clock.now });
  const lifecycle = new CampaignLifecycle(database, scheduler, clock.now);
  const now = new Date(clock.now()).toISOString();
  database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', '/tmp/camp', now);
  database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess', 'ws', now);
  cleanups.push(() => { database.close(); rmSync(dir, { recursive: true, force: true }); });
  return { database, scheduler, leases, registry, lifecycle, clock };
}

function addRunAndTask(database: Database, id: string, clock: Clock): void {
  const now = new Date(clock.now()).toISOString();
  database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run(`run_${id}`, 'ws', 'sess', '{}', 'running', now);
  database.db.prepare('INSERT INTO tasks(id,run_id,data,state,priority) VALUES (?,?,?,?,?)').run(id, `run_${id}`, '{}', 'pending', 0);
}

function spec(id: string, campaignId: string, overrides: Partial<TaskSpec> = {}): TaskSpec {
  return {
    id, runId: `run_${id}`, campaignId, parentTaskId: null, role: 'worker',
    objective: 'synthetic child task', dependencies: [], inputs: {},
    allowedResources: { read: ['src/**'], network: false }, modifiableFiles: ['src/**'],
    tools: ['fs.read', 'fs.patch'],
    budget: { maxTurns: 4, maxToolCalls: 10, maxWallMs: 60_000, maxTokens: 8000 },
    outputSchema: null, doneCriterion: 'done', blockingConditions: [], ...overrides
  };
}

/** Coordinator + three children, campaign active. */
function activeCampaign() {
  const context = fixture();
  const { database, registry, lifecycle, clock } = context;
  for (const id of ['coord', 'c1', 'c2', 'c3']) addRunAndTask(database, id, clock);
  const campaign = registry.createCampaign('run_coord', 3, 2);
  registry.attachCoordinator(campaign.id, spec('coord', campaign.id, { role: 'coordinator', tools: ['fs.read'], modifiableFiles: [] }));
  for (const id of ['c1', 'c2', 'c3']) registry.addTask(campaign.id, spec(id, campaign.id, { parentTaskId: 'coord' }));
  lifecycle.setState(campaign.id, 'active');
  return { ...context, campaign };
}

describe('campaign admission and lifecycle', () => {
  test('a paused campaign admits no claims, and its tasks stay pending', () => {
    const { registry, lifecycle, campaign, database } = activeCampaign();
    expect(registry.admit('c1', 'w1')).not.toBeNull();

    lifecycle.pause(campaign.id, 'operator pause');
    expect(registry.admit('c2', 'w2')).toBeNull();
    expect(registry.admit('c3', 'w3')).toBeNull();
    expect(database.db.prepare('SELECT state FROM tasks WHERE id=?').get('c2')).toEqual({ state: 'pending' });

    lifecycle.resume(campaign.id);
    expect(registry.admit('c2', 'w2')).not.toBeNull();
  });

  test('while planning, only the coordinator may be claimed', () => {
    const { database, registry, lifecycle, clock } = fixture();
    for (const id of ['coord', 'c1']) addRunAndTask(database, id, clock);
    const campaign = registry.createCampaign('run_coord');
    registry.attachCoordinator(campaign.id, spec('coord', campaign.id, { role: 'coordinator', tools: ['fs.read'], modifiableFiles: [] }));
    registry.addTask(campaign.id, spec('c1', campaign.id, { parentTaskId: 'coord' }));
    expect(lifecycle.state(campaign.id)).toBe('planning');
    expect(registry.admit('c1', 'w1')).toBeNull();
    expect(registry.admit('coord', 'w0')).not.toBeNull();
  });

  test('cancel stops children: pending tasks are cancelled and running ones are reported for engine cancel', () => {
    const { registry, lifecycle, campaign, database } = activeCampaign();
    expect(registry.admit('c1', 'w1')).not.toBeNull();
    database.db.prepare("UPDATE tasks SET state='running' WHERE id='c1'").run();

    const { runsToCancel, tasksCancelled } = lifecycle.cancel(campaign.id, 'operator cancel');
    expect(tasksCancelled).toEqual(expect.arrayContaining(['c2', 'c3']));
    expect(runsToCancel).toContain('run_c1');
    expect(database.db.prepare('SELECT state FROM tasks WHERE id=?').get('c2')).toEqual({ state: 'cancelled' });
    expect(registry.admit('c3', 'w3')).toBeNull();
    expect(lifecycle.state(campaign.id)).toBe('cancelled');
  });

  test('a cancelled campaign cannot be resumed', () => {
    const { lifecycle, campaign } = activeCampaign();
    lifecycle.cancel(campaign.id, 'stop');
    expect(() => lifecycle.resume(campaign.id)).toThrow(/only a paused campaign/);
  });

  test('restart preserves both the caps and the campaign state', () => {
    const { database, registry, lifecycle, campaign, clock } = activeCampaign();
    for (const id of ['c1', 'c2', 'c3']) expect(registry.admit(id, `w_${id}`)).not.toBeNull();
    lifecycle.pause(campaign.id, 'operator pause');

    // A brand-new process over the same SQLite file.
    const leases2 = new LeaseManager(database, { ttlMs: 5000, now: clock.now });
    const scheduler2 = new Scheduler(database, { leases: leases2, now: clock.now, maxConcurrentWorkers: 3 });
    const registry2 = new CampaignRegistry(database, scheduler2, { now: clock.now });
    const lifecycle2 = new CampaignLifecycle(database, scheduler2, clock.now);

    expect(lifecycle2.state(campaign.id)).toBe('paused');
    expect(registry2.activeSpecialists(campaign.id)).toBe(3);
    lifecycle2.resume(campaign.id);
    expect(registry2.admit('c1', 'w_again')).toBeNull(); // cap still reached
    clock.advance(6000);
    leases2.reapExpired();
    expect(registry2.admit('c1', 'w_after')).not.toBeNull();
  });
});

describe('campaign aggregated budget', () => {
  function charge(database: Database, runId: string, kind: string, quantity: number, cost: number | null = null): void {
    database.db.prepare('INSERT INTO budget_ledger(run_id,recorded_at,kind,quantity,source,cost_usd) VALUES (?,?,?,?,?,?)')
      .run(runId, new Date().toISOString(), kind, quantity, 'measured', cost);
  }

  test('usage is aggregated across every member run', () => {
    const { database, lifecycle, campaign } = activeCampaign();
    database.db.prepare('UPDATE campaigns SET budget=? WHERE id=?').run(JSON.stringify({ maxToolCalls: 10 }), campaign.id);
    charge(database, 'run_c1', 'tool_calls', 4);
    charge(database, 'run_c2', 'tool_calls', 3);
    charge(database, 'run_coord', 'tool_calls', 1);
    const verdict = lifecycle.budgetVerdict(campaign.id);
    expect(verdict.statuses.find(status => status.dimension === 'toolCalls')?.used).toBe(8);
    expect(verdict.exhausted).toEqual([]);
  });

  test('exhaustion is detected and pausing records the reason', () => {
    const { database, lifecycle, registry, campaign } = activeCampaign();
    database.db.prepare('UPDATE campaigns SET budget=? WHERE id=?').run(JSON.stringify({ maxToolCalls: 5 }), campaign.id);
    charge(database, 'run_c1', 'tool_calls', 3);
    charge(database, 'run_c2', 'tool_calls', 3);
    expect(lifecycle.budgetVerdict(campaign.id).exhausted).toContain('toolCalls');

    lifecycle.pause(campaign.id, 'campaign budget exhausted: toolCalls');
    expect(lifecycle.state(campaign.id)).toBe('paused');
    expect(lifecycle.pauseReason(campaign.id)).toMatch(/budget exhausted/);
    expect(registry.admit('c3', 'w3')).toBeNull();
  });

  test('unpriced rows keep the campaign cost unknown, never zero', () => {
    const { database, lifecycle, campaign } = activeCampaign();
    charge(database, 'run_c1', 'tool_calls', 1, 0.5);
    charge(database, 'run_c2', 'tool_calls', 1, null);
    const verdict = lifecycle.budgetVerdict(campaign.id);
    expect(verdict.costKnown).toBe(false);
    expect(verdict.costUsd).toBeNull();
  });

  test('an unlimited dimension is reported as unlimited, not as zero usage', () => {
    const { lifecycle, campaign } = activeCampaign();
    const verdict = lifecycle.budgetVerdict(campaign.id);
    expect(verdict.statuses.every(status => status.state === 'unlimited')).toBe(true);
  });
});

describe('coordinator plan compilation', () => {
  const context = { campaignId: 'camp', runId: 'run_coord', coordinatorTaskId: 'coord', workerLimit: 3 };
  const plan = {
    summary: 'two waves',
    waves: [
      { tasks: [{ key: 'a', role: 'worker', objective: 'edit', tools: ['fs.read', 'fs.patch'], modifiableFiles: ['src/**'], doneCriterion: 'test passes' }] },
      { tasks: [{ key: 'b', role: 'reviewer', objective: 'review', dependsOn: ['a'], tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'review written' }] }
    ]
  };

  test('a valid plan compiles into specs parented to the coordinator', () => {
    const compiled = compilePlan(plan, context);
    expect(compiled.tasks).toHaveLength(2);
    expect(compiled.tasks[0]?.spec.parentTaskId).toBe('coord');
    expect(compiled.tasks[1]?.wave).toBe(1);
    expect(compiled.tasks[1]?.dependsOnKeys).toEqual(['a']);
  });

  test('JSON wrapped in prose or fences is extracted, never evaluated', () => {
    const text = 'Here is the plan:\n```json\n' + JSON.stringify(plan) + '\n```\nDone.';
    expect(compilePlan(extractPlanJson(text), context).tasks).toHaveLength(2);
  });

  test('a wave larger than the worker limit is rejected', () => {
    const tooWide = { summary: 'x', waves: [{ tasks: ['a', 'b', 'c', 'd'].map(key => ({ key, role: 'worker', objective: 'o', tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'd' })) }] };
    expect(() => compilePlan(tooWide, context)).toThrow(/above the campaign worker limit/);
  });

  test('a dependency on the same or a later wave is rejected', () => {
    const bad = { summary: 'x', waves: [{ tasks: [
      { key: 'a', role: 'worker', objective: 'o', dependsOn: ['b'], tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'd' },
      { key: 'b', role: 'worker', objective: 'o', tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'd' }
    ] }] };
    expect(() => compilePlan(bad, context)).toThrow(/same or a later wave/);
  });

  test('unknown dependency keys and duplicate keys are rejected', () => {
    const unknown = { summary: 'x', waves: [{ tasks: [{ key: 'a', role: 'worker', objective: 'o', dependsOn: ['ghost'], tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'd' }] }] };
    expect(() => compilePlan(unknown, context)).toThrow(/unknown key/);
    const duplicate = { summary: 'x', waves: [
      { tasks: [{ key: 'a', role: 'worker', objective: 'o', tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'd' }] },
      { tasks: [{ key: 'a', role: 'worker', objective: 'o', tools: ['fs.read'], modifiableFiles: [], doneCriterion: 'd' }] }
    ] };
    expect(() => compilePlan(duplicate, context)).toThrow(/duplicate task key/);
  });

  test('a plan cannot smuggle traversal paths into a child spec', () => {
    const bad = { summary: 'x', waves: [{ tasks: [{ key: 'a', role: 'worker', objective: 'o', tools: ['fs.patch'], modifiableFiles: ['../../etc/**'], doneCriterion: 'd' }] }] };
    expect(() => compilePlan(bad, context)).toThrow(PlanError);
  });

  test('malformed JSON is a plan error, not a silent empty plan', () => {
    expect(() => extractPlanJson('no json here')).toThrow(PlanError);
    expect(() => extractPlanJson('{"unbalanced": ')).toThrow(PlanError);
  });
});
