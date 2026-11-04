import { randomUUID } from 'node:crypto';
import type { Run, TaskSpec } from '@carls/contracts';
import type { CarlsClient } from '@carls/sdk';
import type { Scheduler } from '@carls/scheduler';
import {
  CampaignRegistry, CampaignLifecycle, compilePlan, extractPlanJson, intersectPermissions,
  PlanError, campaignBudgetSchema, type CampaignBudget, type CampaignState, type RunPermissions
} from '@carls/orchestration';
import type { Mode } from '@carls/contracts';

// Wiring layer. All campaign logic lives in @carls/orchestration; this class only
// connects it to the engine, the scheduler and the daemon's admission queue.
//
// The coordinator is an ORDINARY RUN executed by the existing agent loop. There is
// no parallel process, no second loop and no in-memory plan state: the plan is
// read back from the coordinator run's persisted messages.

export interface CampaignServiceOptions {
  client: CarlsClient;
  scheduler: Scheduler;
  enqueue: (runId: string) => void;
  now?: () => number;
  globalSpecialistLimit?: number;
  /** Real isolation capability, injected so this layer never probes the host itself. */
  isolation?: () => { available: boolean; reason: string | null };
}

export type CampaignBudgetChanges = { [K in keyof CampaignBudget]?: number | null | undefined };

export interface StartCampaignRequest {
  objective: string;
  mode: Mode;
  budget?: CampaignBudgetChanges;
  workerLimit?: number;
}

export interface CampaignView {
  id: string;
  state: CampaignState;
  objective: string;
  mode: Mode;
  coordinatorRunId: string;
  pauseReason: string | null;
  workerLimit: number;
  activeSpecialists: number;
  globalSpecialistLimit: number;
  budget: CampaignBudget;
  budgetStatus: ReturnType<CampaignLifecycle['budgetVerdict']>;
  executionBlocked: boolean;
  executionBlockedReason: string | null;
  createdAt: string;
}

interface CampaignRow {
  id: string; run_id: string; state: string; objective: string; mode: string;
  worker_limit: number; pause_reason: string | null; created_at: string; coordinator_task_id: string | null;
}

export class CampaignService {
  readonly registry: CampaignRegistry;
  readonly lifecycle: CampaignLifecycle;
  private readonly now: () => number;

  constructor(private readonly options: CampaignServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    const database = options.client.repository.database;
    this.registry = new CampaignRegistry(database, options.scheduler, {
      now: this.now,
      ...(options.globalSpecialistLimit === undefined ? {} : { globalSpecialistLimit: options.globalSpecialistLimit })
    });
    this.lifecycle = new CampaignLifecycle(database, options.scheduler, this.now);
  }

  private get database() { return this.options.client.repository.database; }

  private row(campaignId: string): CampaignRow {
    const row = this.database.db.prepare('SELECT id,run_id,state,objective,mode,worker_limit,pause_reason,created_at,coordinator_task_id FROM campaigns WHERE id=?')
      .get(campaignId) as CampaignRow | undefined;
    if (!row) throw new Error(`campaign not found: ${campaignId}`);
    return row;
  }

  /** Campaign that owns a task, if any. */
  campaignForTask(taskId: string): string | null {
    const row = this.database.db.prepare('SELECT campaign_id FROM campaign_tasks WHERE task_id=?').get(taskId) as { campaign_id: string } | undefined;
    return row?.campaign_id ?? null;
  }

  coordinatorSpec(campaignId: string, runId: string, taskId: string, objective: string): TaskSpec {
    return {
      id: taskId, runId, campaignId, parentTaskId: null, role: 'coordinator',
      objective, dependencies: [], inputs: {},
      allowedResources: { read: ['**'], network: false },
      // The coordinator plans; it never writes and never executes.
      modifiableFiles: [], tools: ['fs.list', 'fs.read', 'fs.search'],
      budget: { maxTurns: 8, maxToolCalls: 24, maxWallMs: 300_000, maxTokens: 100_000 },
      outputSchema: null,
      doneCriterion: 'a validated wave plan is produced, or the campaign is blocked with a reason',
      blockingConditions: ['code execution required but isolation unavailable']
    };
  }

  start(request: StartCampaignRequest): { campaignId: string; coordinatorRun: Run } {
    const budget = campaignBudgetSchema.parse(request.budget ?? {});
    // The coordinator runs in PLAN mode regardless of the campaign mode: the
    // engine itself then refuses writes and validation, so the restriction does
    // not depend on the model behaving well.
    const coordinatorRun = this.options.client.start({
      workspace: this.options.client.workspace,
      objective: this.coordinatorObjective(request.objective),
      mode: 'plan',
      budget: {}
    });

    const campaign = this.registry.createCampaign(coordinatorRun.id, request.workerLimit ?? 3, 2);
    this.database.db.prepare('UPDATE campaigns SET objective=?, mode=?, budget=?, updated_at=? WHERE id=?')
      .run(request.objective, request.mode, JSON.stringify(budget), new Date(this.now()).toISOString(), campaign.id);
    this.registry.attachCoordinator(campaign.id, this.coordinatorSpec(campaign.id, coordinatorRun.id, coordinatorRun.taskId, request.objective));

    this.database.db.prepare("UPDATE tasks SET state='pending', priority=10, updated_at=? WHERE id=?")
      .run(new Date(this.now()).toISOString(), coordinatorRun.taskId);
    this.options.enqueue(coordinatorRun.id);
    return { campaignId: campaign.id, coordinatorRun };
  }

  private coordinatorObjective(objective: string): string {
    return [
      'You are the campaign coordinator. You plan work; you never write files and never execute code.',
      'Read the workspace if useful, then reply with ONLY a JSON object of this shape:',
      '{"summary":"...","waves":[{"tasks":[{"key":"a","role":"worker","objective":"...","dependsOn":[],"tools":["fs.read"],"modifiableFiles":[],"read":["src/**"],"doneCriterion":"...","blockingConditions":[]}]}],"risks":[],"executionBlocked":false}',
      'Rules: at most 3 tasks per wave; dependencies may only reference earlier waves; roles are worker, reviewer or integrator.',
      'If the objective cannot be completed without running code and isolation is unavailable, set executionBlocked to true and explain in summary.',
      `Objective: ${objective}`
    ].join('\n');
  }

  /**
   * Called by the runtime when a run settles. For a coordinator that completed,
   * materialize its plan into ordinary child runs and tasks.
   */
  onRunSettled(run: Run): void {
    const campaignId = this.campaignForTask(run.taskId);
    if (campaignId === null) return;
    const row = this.row(campaignId);

    if (row.coordinator_task_id === run.taskId) {
      if (run.state === 'completed') this.materialize(campaignId, run);
      else if (run.state === 'failed' || run.state === 'cancelled') this.lifecycle.setState(campaignId, 'failed', `coordinator run ${run.state}`);
      // paused / blocked / waiting_approval: leave the campaign in planning.
      return;
    }

    // A child settled: re-check the aggregated budget, then try to finish.
    this.enforceBudget(campaignId);
    this.lifecycle.settleIfDone(campaignId);
  }

  private materialize(campaignId: string, coordinatorRun: Run): void {
    const row = this.row(campaignId);
    if (this.lifecycle.hasChildren(campaignId)) return; // idempotent across restarts
    try {
      const messages = this.options.client.repository.messages(coordinatorRun.id);
      const last = [...messages].reverse().find(message => message.role === 'assistant');
      if (!last) throw new PlanError('coordinator produced no assistant message');
      const { plan, tasks } = compilePlan(extractPlanJson(last.content), {
        campaignId, runId: coordinatorRun.id, coordinatorTaskId: coordinatorRun.taskId, workerLimit: row.worker_limit
      });

      const keyToTaskId = new Map<string, string>();
      const waveTaskIds: string[][] = [];
      for (const task of tasks) {
        const childRun = this.options.client.start({
          workspace: this.options.client.workspace,
          objective: task.spec.objective,
          mode: row.mode as Mode,
          budget: {}
        });
        // Persist the real child task id on the spec so claims resolve the spec.
        const spec: TaskSpec = { ...task.spec, id: childRun.taskId, runId: childRun.id };
        this.registry.addTask(campaignId, spec);
        this.database.db.prepare('UPDATE campaign_tasks SET wave=? WHERE task_id=?').run(task.wave, childRun.taskId);
        keyToTaskId.set(task.spec.inputs['key'] ?? task.spec.id, childRun.taskId);
        (waveTaskIds[task.wave] ??= []).push(childRun.taskId);
        this.database.db.prepare("UPDATE tasks SET state='pending', priority=?, updated_at=? WHERE id=?")
          .run(5 - task.wave, new Date(this.now()).toISOString(), childRun.taskId);
      }

      // Explicit dependencies plus an implicit barrier on the previous wave.
      for (const task of tasks) {
        const childTaskId = keyToTaskId.get(task.spec.inputs['key'] ?? task.spec.id)!;
        for (const key of task.dependsOnKeys) {
          const dependency = keyToTaskId.get(key);
          if (dependency) this.options.scheduler.depend(childTaskId, dependency);
        }
        if (task.wave > 0) {
          for (const previous of waveTaskIds[task.wave - 1] ?? []) this.options.scheduler.depend(childTaskId, previous);
        }
      }

      if (plan.executionBlocked) {
        this.lifecycle.setState(campaignId, 'paused', 'coordinator reported that code execution is required but unavailable');
      } else {
        this.lifecycle.setState(campaignId, 'active', null);
      }
      this.database.db.prepare('UPDATE campaigns SET updated_at=? WHERE id=?').run(new Date(this.now()).toISOString(), campaignId);

      if (this.lifecycle.state(campaignId) === 'active') {
        for (const runId of this.lifecycle.childRunIds(campaignId)) this.options.enqueue(runId);
      }
    } catch (error) {
      const reason = error instanceof PlanError ? error.message : `plan materialization failed: ${error instanceof Error ? error.message : String(error)}`;
      this.lifecycle.setState(campaignId, 'failed', reason.slice(0, 1000));
    }
  }

  /** Pause the campaign when its aggregated budget is exhausted. */
  enforceBudget(campaignId: string): boolean {
    if (this.lifecycle.state(campaignId) !== 'active') return false;
    const verdict = this.lifecycle.budgetVerdict(campaignId);
    if (verdict.exhausted.length === 0) return false;
    this.pause(campaignId, `campaign budget exhausted: ${verdict.exhausted.join(', ')}`);
    return true;
  }

  pause(campaignId: string, reason: string): CampaignView {
    const { runsToPause } = this.lifecycle.pause(campaignId, reason);
    for (const runId of runsToPause) {
      try { this.options.client.engine.requestControl(runId, 'pause', 'campaign'); }
      catch { /* already terminal or not pausable; task-level admission is already closed */ }
    }
    return this.status(campaignId);
  }

  resume(campaignId: string): CampaignView {
    // Refuse to resume straight back into an exhausted budget.
    const verdict = this.lifecycle.budgetVerdict(campaignId);
    if (verdict.exhausted.length > 0) {
      throw new Error(`campaign budget still exhausted: ${verdict.exhausted.join(', ')}; raise the limit before resuming`);
    }
    const { runsToResume } = this.lifecycle.resume(campaignId);
    for (const runId of runsToResume) {
      this.database.db.prepare("UPDATE tasks SET state='pending', not_before=NULL, updated_at=? WHERE id=? AND state NOT IN ('completed','cancelled','failed')")
        .run(new Date(this.now()).toISOString(), this.options.client.repository.run(runId).taskId);
      this.options.enqueue(runId);
    }
    return this.status(campaignId);
  }

  cancel(campaignId: string, reason: string): CampaignView {
    const { runsToCancel } = this.lifecycle.cancel(campaignId, reason);
    for (const runId of runsToCancel) {
      try { this.options.client.engine.requestControl(runId, 'cancel', 'campaign'); }
      catch { /* already terminal */ }
    }
    return this.status(campaignId);
  }

  increaseBudget(campaignId: string, changes: CampaignBudgetChanges, actorId: string, reason: string): CampaignView {
    if (reason.trim().length === 0) throw new Error('a reason is required to raise a campaign budget');
    const current = this.lifecycle.budget(campaignId);
    const next = { ...current };
    for (const [key, value] of Object.entries(changes) as [keyof CampaignBudget, number | null | undefined][]) {
      if (value === null || value === undefined) continue;
      const existing = current[key];
      if (existing !== null && value < existing) throw new Error(`campaign budget ${key} may only be raised, not lowered`);
      next[key] = value;
    }
    campaignBudgetSchema.parse(next);
    this.database.db.prepare('UPDATE campaigns SET budget=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(next), new Date(this.now()).toISOString(), campaignId);
    void actorId;
    return this.status(campaignId);
  }

  /** Effective permissions a child would get, for honest reporting. */
  childPermissions(campaignId: string, taskId: string): ReturnType<typeof intersectPermissions> {
    const row = this.row(campaignId);
    const spec = this.registry.spec(taskId);
    const run: RunPermissions = {
      mode: row.mode as Mode,
      tools: ['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run'],
      writablePatterns: ['**'], readablePatterns: ['**'], network: false, denyPaths: []
    };
    return intersectPermissions(run, spec);
  }

  status(campaignId: string): CampaignView {
    const row = this.row(campaignId);
    const isolation = this.options.isolation?.() ?? { available: true, reason: null };
    return {
      id: row.id,
      state: campaignStateValue(row.state),
      objective: row.objective,
      mode: row.mode as Mode,
      coordinatorRunId: row.run_id,
      pauseReason: row.pause_reason,
      workerLimit: row.worker_limit,
      activeSpecialists: this.registry.activeSpecialists(campaignId),
      globalSpecialistLimit: this.registry.globalSpecialistLimit,
      budget: this.lifecycle.budget(campaignId),
      budgetStatus: this.lifecycle.budgetVerdict(campaignId),
      executionBlocked: !isolation.available,
      executionBlockedReason: isolation.available ? null : `code execution blocked: ${isolation.reason ?? 'sandbox unavailable'}`,
      createdAt: row.created_at
    };
  }

  list(): CampaignView[] {
    const rows = this.database.db.prepare('SELECT id FROM campaigns ORDER BY created_at DESC').all() as { id: string }[];
    return rows.map(row => this.status(row.id));
  }

  tasks(campaignId: string): { taskId: string; runId: string; role: string; state: string; wave: number; dependencies: string[]; objective: string }[] {
    this.row(campaignId);
    const rows = this.database.db.prepare(`
      SELECT ct.task_id, ct.role, ct.wave, t.run_id, t.state
      FROM campaign_tasks ct JOIN tasks t ON t.id=ct.task_id
      WHERE ct.campaign_id=? ORDER BY ct.wave, ct.rowid`).all(campaignId) as unknown as
      { task_id: string; role: string; wave: number; run_id: string; state: string }[];
    return rows.map(row => ({
      taskId: row.task_id, runId: row.run_id, role: row.role, state: row.state, wave: row.wave,
      dependencies: this.options.scheduler.dependencies(row.task_id),
      objective: this.registry.spec(row.task_id).objective
    }));
  }
}

function campaignStateValue(value: string): CampaignState {
  return value as CampaignState;
}

export const newCampaignId = (): string => randomUUID();
