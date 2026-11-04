import { randomUUID } from 'node:crypto';
import { reviewVerdictSchema, type Run, type TaskSpec, type PersistedReview } from '@carls/contracts';
import type { CarlsClient } from '@carls/sdk';
import type { Scheduler } from '@carls/scheduler';
import {
  CampaignRegistry, CampaignLifecycle, compilePlan, extractPlanJson, intersectPermissions,
  collectEvidence, validateWorkerResult, CANONICAL_VALIDATION_TEST,
  ReviewRegistry, deriveChildBudget, childTaskBudget, sharesRespectCampaign,
  PlanError, campaignBudgetSchema, type CampaignBudget, type CampaignState, type RunPermissions,
  type ValidationOutcome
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

export interface ChildValidation {
  accepted: boolean;
  state: string;
  reasons: { code: string; detail: string }[];
  evidence: { invocations: number; modifiedFiles: string[]; tests: { name: string; status: 'passed' | 'failed' | 'skipped'; detail: string }[] };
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
  budgetNotes: { taskId: string; reason: string; at: string }[];
  reviews: PersistedReview[];
  createdAt: string;
}

interface CampaignRow {
  id: string; run_id: string; state: string; objective: string; mode: string;
  worker_limit: number; pause_reason: string | null; created_at: string; coordinator_task_id: string | null;
}

export class CampaignService {
  readonly registry: CampaignRegistry;
  readonly lifecycle: CampaignLifecycle;
  readonly reviews: ReviewRegistry;
  private readonly now: () => number;

  constructor(private readonly options: CampaignServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    const database = options.client.repository.database;
    this.reviews = new ReviewRegistry(database, options.scheduler, this.now);
    this.registry = new CampaignRegistry(database, options.scheduler, {
      now: this.now, reviews: this.reviews,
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

    // A child stopped on its own share: record why, without pausing its siblings.
    if (run.state === 'paused' && run.blockReason) {
      this.noteChildBudgetStop(campaignId, run.taskId, run.blockReason);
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

      const campaignBudget = this.lifecycle.budget(campaignId);
      const childCount = tasks.length;
      const share = deriveChildBudget(campaignBudget, childCount);
      if (!sharesRespectCampaign(campaignBudget, childCount, share)) {
        throw new PlanError('derived child budgets would exceed the campaign budget');
      }

      const keyToTaskId = new Map<string, string>();
      const waveTaskIds: string[][] = [];
      for (const task of tasks) {
        const childRun = this.options.client.start({
          workspace: this.options.client.workspace,
          objective: task.spec.objective,
          mode: row.mode as Mode,
          // The ENGINE enforces the share, so an exhausted child pauses itself
          // and cannot consume its siblings' allowance.
          budget: share
        });
        // The task id only exists now. Rewrite the pending run's first message so
        // the reporting instructions quote the REAL id; the run has not been
        // claimed yet, and the daemon is the only writer.
        this.options.client.repository.messagesReplace(childRun.id, [
          { role: 'user', content: this.childObjective(task.spec.objective, childRun.taskId, task.spec.role) }
        ]);
        // Persist the real child task id on the spec so claims resolve the spec.
        const spec: TaskSpec = { ...task.spec, id: childRun.taskId, runId: childRun.id, budget: childTaskBudget(share) };
        this.registry.addTask(campaignId, spec);
        this.registry.setChildBudget(childRun.taskId, share);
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


  /**
   * The integration gate. A child run reaching `completed` is NOT enough: its
   * WorkerResult must be structurally valid and its factual claims must be
   * corroborated by the journal. A rejected result is persisted, the task is left
   * for review, and the campaign is paused instead of quietly counting it as done.
   */
  gateChildCompletion(run: Run): ValidationOutcome | null {
    const campaignId = this.campaignForTask(run.taskId);
    if (campaignId === null) return null;
    const row = this.row(campaignId);
    if (row.coordinator_task_id === run.taskId) return null; // the plan is gated at compile time

    const spec = this.registry.spec(run.taskId);
    const effective = this.childPermissions(campaignId, run.taskId);
    const evidence = collectEvidence(this.options.client.repository.invocations(run.id));

    let raw: unknown = null;
    let extractionError: string | null = null;
    try {
      const messages = this.options.client.repository.messages(run.id);
      const last = [...messages].reverse().find(message => message.role === 'assistant');
      if (!last) extractionError = 'child produced no assistant message';
      else raw = extractPlanJson(last.content);
    } catch (error) {
      extractionError = error instanceof Error ? error.message : String(error);
    }

    const outcome = extractionError !== null
      ? { accepted: false, state: 'partial' as const, result: null,
          reasons: [{ code: 'malformed' as const, detail: `no WorkerResult produced: ${extractionError}` }] }
      : validateWorkerResult(raw, spec, evidence, effective);

    // A reviewer's deliverable IS the verdict. Without a valid one the review
    // did not happen, so the result is not accepted and nothing may integrate.
    if (outcome.accepted && spec.role === 'reviewer' && outcome.result) {
      const parsedVerdict = reviewVerdictSchema.safeParse(outcome.result.output);
      if (!parsedVerdict.success) {
        outcome.accepted = false;
        outcome.state = outcome.result.state === 'completed' ? 'partial' : outcome.result.state;
        outcome.reasons.push({ code: 'output-schema-violation', detail: `reviewer produced no valid verdict: ${parsedVerdict.error.issues.map(issue => issue.message).join('; ').slice(0, 300)}` });
      } else {
        const targets = this.options.scheduler.dependencies(run.taskId)
          .map(taskId => ({ taskId, role: this.roleOf(campaignId, taskId) }))
          .filter(entry => entry.role === 'worker');
        if (targets.length === 0) {
          outcome.accepted = false;
          outcome.reasons.push({ code: 'output-schema-violation', detail: 'reviewer has no worker dependency to review' });
        }
        for (const target of targets) {
          this.reviews.recordVerdict({ campaignId, targetTaskId: target.taskId, reviewerTaskId: run.taskId, verdict: parsedVerdict.data });
        }
      }
    }

    this.database.db.prepare('UPDATE campaign_tasks SET result=?, validation=? WHERE task_id=?')
      .run(outcome.result === null ? null : JSON.stringify(outcome.result), JSON.stringify({
        accepted: outcome.accepted, state: outcome.state, reasons: outcome.reasons,
        evidence: { invocations: evidence.calls.length, modifiedFiles: evidence.modifiedFiles, tests: evidence.tests }
      }), run.taskId);

    if (!outcome.accepted) {
      const detail = outcome.reasons.map(reason => `${reason.code}: ${reason.detail}`).join('; ').slice(0, 800);
      // Pause rather than fail: a rejected claim needs a human, not an automatic retry.
      if (this.lifecycle.state(campaignId) === 'active' || this.lifecycle.state(campaignId) === 'planning') {
        this.pause(campaignId, `child result rejected for task ${run.taskId}; not integrated. ${detail}`);
      }
    }
    return outcome;
  }

  private roleOf(campaignId: string, taskId: string): string | null {
    const row = this.database.db.prepare('SELECT role FROM campaign_tasks WHERE campaign_id=? AND task_id=?').get(campaignId, taskId) as { role: string } | undefined;
    return row?.role ?? null;
  }

  /** Record that a child stopped on its OWN share; the campaign keeps going. */
  noteChildBudgetStop(campaignId: string, taskId: string, reason: string): void {
    const row = this.database.db.prepare('SELECT budget_notes FROM campaigns WHERE id=?').get(campaignId) as { budget_notes: string } | undefined;
    const notes = JSON.parse(row?.budget_notes ?? '[]') as { taskId: string; reason: string; at: string }[];
    if (notes.some(note => note.taskId === taskId)) return;
    notes.push({ taskId, reason: reason.slice(0, 500), at: new Date(this.now()).toISOString() });
    this.database.db.prepare('UPDATE campaigns SET budget_notes=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(notes), new Date(this.now()).toISOString(), campaignId);
  }

  budgetNotes(campaignId: string): { taskId: string; reason: string; at: string }[] {
    const row = this.database.db.prepare('SELECT budget_notes FROM campaigns WHERE id=?').get(campaignId) as { budget_notes: string } | undefined;
    return JSON.parse(row?.budget_notes ?? '[]') as { taskId: string; reason: string; at: string }[];
  }

  reviewVerdicts(campaignId: string): PersistedReview[] { return this.reviews.verdicts(campaignId); }

  /** Persisted verdict for a child task, for the CLI and for post-restart inspection. */
  childValidation(taskId: string): ChildValidation | null {
    const row = this.database.db.prepare('SELECT validation FROM campaign_tasks WHERE task_id=?').get(taskId) as { validation: string | null } | undefined;
    if (!row?.validation) return null;
    return JSON.parse(row.validation) as ChildValidation;
  }

  private childObjective(objective: string, taskId: string, role: string): string {
    return [
      objective,
      '',
      'When finished, reply with ONLY a JSON WorkerResult object. Prose is not proof of execution:',
      'every invocation, modified file and test you claim is cross-checked against the engine journal.',
      `Use exactly "taskId":"${taskId}" and "role":"${role}".`,
      `The only test name the journal can corroborate is "${CANONICAL_VALIDATION_TEST}"; do not invent per-test names.`,
      'Template: {"taskId":"...","role":"...","state":"completed|partial|blocked|failed","summary":"...","artifacts":[],',
      '"modifiedFiles":[],"commandsRun":[],"tests":[],"output":null,"sources":[],"risks":[],"unverified":[],"nextAction":"..."}',
      'Claim only files you actually modified through fs.patch. If you could not finish, say so with state "partial" or "blocked".',
      'Cite commands by the callId you used, never by an internal id.',
      role === 'reviewer'
        ? 'You are the REVIEWER. Your "output" MUST be a verdict object: {"decision":"approve|reject","evidenceReviewed":["callId or path"],"criterion":"...","summary":"..."}. Nothing integrates without it. You may not patch files.'
        : '',
      role === 'integrator'
        ? 'You are the INTEGRATOR. You only start after a different task has reviewed and approved the work you depend on; you cannot approve your own.'
        : ''
    ].filter(Boolean).join('\n');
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
      budgetNotes: this.budgetNotes(campaignId),
      reviews: this.reviewVerdicts(campaignId),
      createdAt: row.created_at
    };
  }

  list(): CampaignView[] {
    const rows = this.database.db.prepare('SELECT id FROM campaigns ORDER BY created_at DESC').all() as { id: string }[];
    return rows.map(row => this.status(row.id));
  }

  tasks(campaignId: string): { taskId: string; runId: string; role: string; state: string; wave: number; dependencies: string[]; objective: string; validation: ChildValidation | null; childBudget: ReturnType<CampaignRegistry['childBudget']> }[] {
    this.row(campaignId);
    const rows = this.database.db.prepare(`
      SELECT ct.task_id, ct.role, ct.wave, t.run_id, t.state
      FROM campaign_tasks ct JOIN tasks t ON t.id=ct.task_id
      WHERE ct.campaign_id=? ORDER BY ct.wave, ct.rowid`).all(campaignId) as unknown as
      { task_id: string; role: string; wave: number; run_id: string; state: string }[];
    return rows.map(row => ({
      taskId: row.task_id, runId: row.run_id, role: row.role, state: row.state, wave: row.wave,
      dependencies: this.options.scheduler.dependencies(row.task_id),
      objective: this.registry.spec(row.task_id).objective,
      validation: this.childValidation(row.task_id),
      childBudget: this.registry.childBudget(row.task_id)
    }));
  }
}

function campaignStateValue(value: string): CampaignState {
  return value as CampaignState;
}

export const newCampaignId = (): string => randomUUID();
