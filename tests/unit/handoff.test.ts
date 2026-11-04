import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@carls/storage';
import { LeaseManager, Scheduler } from '@carls/scheduler';
import {
  CampaignRegistry, CampaignLifecycle, ReviewRegistry, ReviewError,
  deriveChildBudget, sharesRespectCampaign, BudgetShareError, DEFAULT_CHILD_CAPS,
  intersectPermissions, type RunPermissions
} from '@carls/orchestration';
import type { TaskSpec, CampaignBudget, ReviewVerdict } from '@carls/contracts';

class Clock { constructor(public value = 1_000_000) {} now = (): number => this.value; advance(ms: number): void { this.value += ms; } }

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const clock = new Clock();
  const dir = mkdtempSync(join(tmpdir(), 'carls-handoff-'));
  const database = new Database(dir);
  const leases = new LeaseManager(database, { ttlMs: 5000, now: clock.now });
  const scheduler = new Scheduler(database, { leases, now: clock.now, maxConcurrentWorkers: 3 });
  const reviews = new ReviewRegistry(database, scheduler, clock.now);
  const registry = new CampaignRegistry(database, scheduler, { now: clock.now, reviews });
  const lifecycle = new CampaignLifecycle(database, scheduler, clock.now);
  const now = new Date(clock.now()).toISOString();
  database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', '/tmp/handoff', now);
  database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess', 'ws', now);
  cleanups.push(() => { database.close(); rmSync(dir, { recursive: true, force: true }); });
  return { database, scheduler, leases, registry, lifecycle, reviews, clock };
}

function addRunAndTask(database: Database, id: string, clock: Clock): void {
  const now = new Date(clock.now()).toISOString();
  database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run(`run_${id}`, 'ws', 'sess', '{}', 'running', now);
  database.db.prepare('INSERT INTO tasks(id,run_id,data,state,priority) VALUES (?,?,?,?,?)').run(id, `run_${id}`, '{}', 'pending', 0);
}

function spec(id: string, campaignId: string, role: TaskSpec['role'], overrides: Partial<TaskSpec> = {}): TaskSpec {
  return {
    id, runId: `run_${id}`, campaignId, parentTaskId: null, role,
    objective: 'synthetic task', dependencies: [], inputs: {},
    allowedResources: { read: ['src/**'], network: false },
    modifiableFiles: role === 'worker' || role === 'integrator' ? ['src/**'] : [],
    tools: role === 'reviewer' ? ['fs.read'] : ['fs.read', 'fs.patch'],
    budget: { maxTurns: 4, maxToolCalls: 10, maxWallMs: 60_000, maxTokens: 8000 },
    outputSchema: null, doneCriterion: 'done', blockingConditions: [], ...overrides
  };
}

const VERDICT: ReviewVerdict = {
  decision: 'approve', evidenceReviewed: ['call_read-1', 'src/add.mjs'],
  criterion: 'the change matches the objective and validation passed', summary: 'Reviewed and approved.'
};

/** coordinator + worker + reviewer + integrator, integrator depends on the worker. */
function handoffCampaign() {
  const context = fixture();
  const { database, registry, lifecycle, scheduler, clock } = context;
  for (const id of ['coord', 'work', 'rev', 'integ']) addRunAndTask(database, id, clock);
  const campaign = registry.createCampaign('run_coord', 3, 2);
  registry.attachCoordinator(campaign.id, spec('coord', campaign.id, 'coordinator', { tools: ['fs.read'], modifiableFiles: [] }));
  registry.addTask(campaign.id, spec('work', campaign.id, 'worker', { parentTaskId: 'coord' }));
  registry.addTask(campaign.id, spec('rev', campaign.id, 'reviewer', { parentTaskId: 'coord' }));
  registry.addTask(campaign.id, spec('integ', campaign.id, 'integrator', { parentTaskId: 'coord' }));
  scheduler.depend('rev', 'work');
  scheduler.depend('integ', 'work');
  lifecycle.setState(campaign.id, 'active');
  return { ...context, campaign };
}

describe('reviewer to integrator handoff', () => {
  test('integration without a verdict is refused and the integrator is not admitted', () => {
    const { registry, reviews, campaign } = handoffCampaign();
    const check = reviews.canIntegrate(campaign.id, 'integ');
    expect(check.allowed).toBe(false);
    expect(check.reasons.join(' ')).toMatch(/no review verdict/);
    // The campaign waits: the task stays pending rather than running by default.
    expect(registry.admit('integ', 'w-integ')).toBeNull();
  });

  test('a negative verdict blocks integration', () => {
    const { registry, reviews, campaign } = handoffCampaign();
    reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'rev', verdict: { ...VERDICT, decision: 'reject', summary: 'validation was not run' } });
    const check = reviews.canIntegrate(campaign.id, 'integ');
    expect(check.allowed).toBe(false);
    expect(check.reasons.join(' ')).toMatch(/rejected by review/);
    expect(registry.admit('integ', 'w-integ')).toBeNull();
  });

  test('a favourable verdict from a DIFFERENT reviewer allows integration', () => {
    const { registry, reviews, campaign } = handoffCampaign();
    const persisted = reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'rev', verdict: VERDICT });
    expect(persisted.author).toBe('reviewer:rev');
    expect(persisted.reviewerTaskId).not.toBe('integ');
    expect(persisted.createdAt).toBeTruthy();
    expect(persisted.evidenceReviewed).toEqual(VERDICT.evidenceReviewed);
    expect(persisted.criterion).toBe(VERDICT.criterion);

    expect(reviews.canIntegrate(campaign.id, 'integ').allowed).toBe(true);
    expect(registry.admit('integ', 'w-integ')).not.toBeNull();
  });

  test('only a reviewer may author a verdict', () => {
    const { reviews, campaign } = handoffCampaign();
    expect(() => reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'integ', verdict: VERDICT }))
      .toThrow(ReviewError);
    expect(() => reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'work', verdict: VERDICT }))
      .toThrow(/only a reviewer/);
  });

  test('a reviewer may not review its own task', () => {
    const { reviews, campaign } = handoffCampaign();
    expect(() => reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'rev', reviewerTaskId: 'rev', verdict: VERDICT }))
      .toThrow(/own task/);
  });

  test('the integrator cannot rely on a verdict it authored itself', () => {
    const { database, reviews, campaign } = handoffCampaign();
    // Force the pathological case BEFORE recording: the reviewing task and the
    // integrating task are backed by the same run, so the verdict is self-authored.
    database.db.prepare("UPDATE tasks SET run_id='run_integ' WHERE id='rev'").run();
    reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'rev', verdict: VERDICT });
    const check = reviews.canIntegrate(campaign.id, 'integ');
    expect(check.allowed).toBe(false);
    expect(check.reasons.join(' ')).toMatch(/self-approval/);
  });

  test('the reviewer role cannot patch, so it cannot integrate by itself', () => {
    const { registry, campaign } = handoffCampaign();
    const run: RunPermissions = { mode: 'auto', tools: ['fs.read', 'fs.patch'], writablePatterns: ['**'], readablePatterns: ['**'], network: false, denyPaths: [] };
    const effective = intersectPermissions(run, registry.spec('rev'));
    expect(effective.tools).not.toContain('fs.patch');
    expect(effective.modifiableFiles).toEqual([]);
    void campaign;
  });

  test('a verdict survives restart and still gates integration', () => {
    const { database, scheduler, reviews, campaign, clock } = handoffCampaign();
    reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'rev', verdict: VERDICT });
    const reviews2 = new ReviewRegistry(database, scheduler, clock.now);
    const registry2 = new CampaignRegistry(database, scheduler, { now: clock.now, reviews: reviews2 });
    expect(reviews2.verdictFor('work')?.decision).toBe('approve');
    expect(registry2.admit('integ', 'w2')).not.toBeNull();
  });

  test('a re-review supersedes the previous verdict explicitly', () => {
    const { reviews, campaign } = handoffCampaign();
    reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'rev', verdict: VERDICT });
    reviews.recordVerdict({ campaignId: campaign.id, targetTaskId: 'work', reviewerTaskId: 'rev', verdict: { ...VERDICT, decision: 'reject', summary: 'second look found a defect' } });
    expect(reviews.verdicts(campaign.id)).toHaveLength(1);
    expect(reviews.canIntegrate(campaign.id, 'integ').allowed).toBe(false);
  });
});

describe('per-child budget shares', () => {
  const campaignBudget: CampaignBudget = { maxToolCalls: 30, maxTokens: 9000, maxWallMs: 60_000, maxDiskBytes: null };

  test('shares are bounded and their sum never exceeds the campaign budget', () => {
    const share = deriveChildBudget(campaignBudget, 3);
    expect(share.maxToolCalls).toBe(10);
    expect(share.maxReportedTokens).toBe(3000);
    expect(share.maxDurationMs).toBe(20_000);
    expect(sharesRespectCampaign(campaignBudget, 3, share)).toBe(true);
  });

  test('floor division keeps the invariant when the limit does not divide evenly', () => {
    const budget: CampaignBudget = { ...campaignBudget, maxToolCalls: 10 };
    const share = deriveChildBudget(budget, 3);
    expect(share.maxToolCalls).toBe(3);
    expect(share.maxToolCalls * 3).toBeLessThanOrEqual(10);
    expect(sharesRespectCampaign(budget, 3, share)).toBe(true);
  });

  test('a budget too small to give every child one unit is refused, not oversubscribed', () => {
    const budget: CampaignBudget = { ...campaignBudget, maxToolCalls: 2 };
    expect(() => deriveChildBudget(budget, 3)).toThrow(BudgetShareError);
  });

  test('an unlimited campaign dimension still yields a bounded child cap', () => {
    const share = deriveChildBudget({ maxToolCalls: null, maxTokens: null, maxWallMs: null, maxDiskBytes: null }, 3);
    expect(share.maxToolCalls).toBe(DEFAULT_CHILD_CAPS.maxToolCalls);
    expect(share.maxReportedTokens).toBe(DEFAULT_CHILD_CAPS.maxReportedTokens);
  });

  test('a share is never larger than the conservative default cap', () => {
    const share = deriveChildBudget({ ...campaignBudget, maxToolCalls: 1_000_000 }, 2);
    expect(share.maxToolCalls).toBe(DEFAULT_CHILD_CAPS.maxToolCalls);
  });

  test('the persisted share survives restart and is not re-derived larger', () => {
    const { database, registry, lifecycle, campaign, clock } = handoffCampaign();
    const share = deriveChildBudget(campaignBudget, 3);
    registry.setChildBudget('work', share);
    // Campaign budget is raised later; the already-granted share must not grow.
    database.db.prepare('UPDATE campaigns SET budget=? WHERE id=?').run(JSON.stringify({ ...campaignBudget, maxToolCalls: 300 }), campaign.id);

    const scheduler2 = new Scheduler(database, { now: clock.now });
    const registry2 = new CampaignRegistry(database, scheduler2, { now: clock.now });
    expect(registry2.childBudget('work')).toEqual(share);
    void lifecycle;
  });

  test('a child exhausting its share does not consume its siblings allowance', () => {
    const { database, registry, lifecycle, campaign } = handoffCampaign();
    const share = deriveChildBudget(campaignBudget, 3);
    for (const id of ['work', 'rev', 'integ']) registry.setChildBudget(id, share);

    // 'work' burns its whole tool-call share.
    database.db.prepare('INSERT INTO budget_ledger(run_id,recorded_at,kind,quantity,source) VALUES (?,?,?,?,?)')
      .run('run_work', new Date().toISOString(), 'tool_calls', share.maxToolCalls, 'measured');

    const own = database.db.prepare("SELECT SUM(quantity) AS n FROM budget_ledger WHERE run_id='run_work' AND kind='tool_calls'").get() as { n: number };
    const sibling = database.db.prepare("SELECT COALESCE(SUM(quantity),0) AS n FROM budget_ledger WHERE run_id='run_rev' AND kind='tool_calls'").get() as { n: number };
    expect(own.n).toBe(share.maxToolCalls);
    expect(sibling.n).toBe(0);

    // The aggregate is still within the campaign budget, so siblings may run.
    const verdict = lifecycle.budgetVerdict(campaign.id);
    expect(verdict.exhausted).toEqual([]);
    void campaign;
  });

  test('aggregate consumption across children is still capped by the campaign budget', () => {
    const { database, lifecycle, campaign } = handoffCampaign();
    database.db.prepare('UPDATE campaigns SET budget=? WHERE id=?').run(JSON.stringify({ maxToolCalls: 6 }), campaign.id);
    for (const runId of ['run_work', 'run_rev', 'run_integ']) {
      database.db.prepare('INSERT INTO budget_ledger(run_id,recorded_at,kind,quantity,source) VALUES (?,?,?,?,?)')
        .run(runId, new Date().toISOString(), 'tool_calls', 2, 'measured');
    }
    const verdict = lifecycle.budgetVerdict(campaign.id);
    expect(verdict.statuses.find(status => status.dimension === 'toolCalls')?.used).toBe(6);
    expect(verdict.exhausted).toContain('toolCalls');
  });

  test('restart preserves recorded consumption', () => {
    const { database, campaign, clock } = handoffCampaign();
    database.db.prepare('INSERT INTO budget_ledger(run_id,recorded_at,kind,quantity,source) VALUES (?,?,?,?,?)')
      .run('run_work', new Date().toISOString(), 'tool_calls', 7, 'measured');
    const scheduler2 = new Scheduler(database, { now: clock.now });
    const lifecycle2 = new CampaignLifecycle(database, scheduler2, clock.now);
    expect(lifecycle2.budgetVerdict(campaign.id).statuses.find(status => status.dimension === 'toolCalls')?.used).toBe(7);
  });
});
