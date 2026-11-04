import { randomUUID } from 'node:crypto';
import { taskSpecSchema, type AgentRole, type TaskSpec } from '@carls/contracts';
import type { Database } from '@carls/storage';
import type { Lease, Scheduler } from '@carls/scheduler';
import { campaignStateSchema, type CampaignState } from './lifecycle.js';
import type { ReviewRegistry } from './reviews.js';
import type { ChildRunBudget } from './budget-share.js';

// Campaigns add admission control ON TOP of the existing scheduler. They do not
// create a second queue, a second daemon or a second permission system:
// specialists are ordinary `tasks` rows claimed through Scheduler.claimTask, and
// every limit is counted from the persisted `leases` table. That is what makes
// the limits survive a daemon restart.

export const MAX_CAMPAIGN_SPECIALISTS = 3;
export const DEFAULT_GLOBAL_SPECIALISTS = 3;

export class DelegationDepthError extends Error {
  constructor(taskId: string, depth: number, maxDepth: number) {
    super(`Task ${taskId} would reach delegation depth ${String(depth)}, above the campaign maximum of ${String(maxDepth)}`);
  }
}

export interface Campaign {
  id: string;
  runId: string;
  workerLimit: number;
  maxDepth: number;
}

interface CampaignRow { id: string; run_id: string; worker_limit: number; max_depth: number }
interface MembershipRow { campaign_id: string; role: AgentRole; depth: number }

export interface AdmissionOptions {
  /** Global cap across all campaigns, in addition to the per-campaign cap. */
  globalSpecialistLimit?: number;
  now?: () => number;
  /** When present, integrator tasks are gated on a persisted favourable review. */
  reviews?: ReviewRegistry;
}

export class CampaignRegistry {
  private readonly now: () => number;
  private readonly reviews: ReviewRegistry | null;
  readonly globalSpecialistLimit: number;

  constructor(
    private readonly database: Database,
    private readonly scheduler: Scheduler,
    options: AdmissionOptions = {}
  ) {
    this.now = options.now ?? (() => Date.now());
    this.reviews = options.reviews ?? null;
    const limit = options.globalSpecialistLimit ?? DEFAULT_GLOBAL_SPECIALISTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > DEFAULT_GLOBAL_SPECIALISTS) {
      throw new Error(`globalSpecialistLimit must be an integer in [1, ${String(DEFAULT_GLOBAL_SPECIALISTS)}]`);
    }
    this.globalSpecialistLimit = limit;
  }

  createCampaign(runId: string, workerLimit = MAX_CAMPAIGN_SPECIALISTS, maxDepth = 2): Campaign {
    if (!Number.isInteger(workerLimit) || workerLimit < 1 || workerLimit > MAX_CAMPAIGN_SPECIALISTS) {
      throw new Error(`workerLimit must be an integer in [1, ${String(MAX_CAMPAIGN_SPECIALISTS)}]`);
    }
    const campaign: Campaign = { id: randomUUID(), runId, workerLimit, maxDepth };
    this.database.db.prepare('INSERT INTO campaigns(id,run_id,worker_limit,max_depth,created_at) VALUES (?,?,?,?,?)')
      .run(campaign.id, runId, workerLimit, maxDepth, new Date(this.now()).toISOString());
    return campaign;
  }

  campaign(id: string): Campaign {
    const row = this.database.db.prepare('SELECT id,run_id,worker_limit,max_depth FROM campaigns WHERE id=?').get(id) as CampaignRow | undefined;
    if (!row) throw new Error(`campaign not found: ${id}`);
    return { id: row.id, runId: row.run_id, workerLimit: row.worker_limit, maxDepth: row.max_depth };
  }

  /**
   * Register an existing scheduler task as campaign work. The task row must
   * already exist: this never inserts into a private queue.
   */
  addTask(campaignId: string, rawSpec: TaskSpec): { spec: TaskSpec; depth: number } {
    const spec = taskSpecSchema.parse(rawSpec);
    if (spec.campaignId !== campaignId) throw new Error(`spec.campaignId (${String(spec.campaignId)}) must equal ${campaignId}`);
    const campaign = this.campaign(campaignId);

    let depth = 0;
    if (spec.parentTaskId !== null) {
      const parent = this.database.db.prepare('SELECT campaign_id,role,depth FROM campaign_tasks WHERE task_id=?').get(spec.parentTaskId) as MembershipRow | undefined;
      if (!parent) throw new Error(`parent task ${spec.parentTaskId} is not part of a campaign`);
      if (parent.campaign_id !== campaignId) throw new Error('delegation may not cross campaigns');
      depth = parent.depth + 1;
    }
    if (depth > campaign.maxDepth) throw new DelegationDepthError(spec.id, depth, campaign.maxDepth);

    this.database.db.prepare('INSERT INTO campaign_tasks(task_id,campaign_id,role,depth,spec) VALUES (?,?,?,?,?)')
      .run(spec.id, campaignId, spec.role, depth, JSON.stringify(spec));
    return { spec, depth };
  }

  stateOf(campaignId: string): CampaignState {
    const row = this.database.db.prepare('SELECT state FROM campaigns WHERE id=?').get(campaignId) as { state: string } | undefined;
    if (!row) throw new Error(`campaign not found: ${campaignId}`);
    return campaignStateSchema.parse(row.state);
  }

  /** Register the coordinator task of a freshly created campaign. */
  attachCoordinator(campaignId: string, spec: TaskSpec): void {
    if (spec.role !== 'coordinator') throw new Error('the campaign root must have the coordinator role');
    this.addTask(campaignId, spec);
    this.database.db.prepare('UPDATE campaigns SET coordinator_task_id=?, updated_at=? WHERE id=?')
      .run(spec.id, new Date(this.now()).toISOString(), campaignId);
  }

  /** Persist the share so a restart cannot re-derive a larger allowance. */
  setChildBudget(taskId: string, budget: ChildRunBudget): void {
    this.database.db.prepare('UPDATE campaign_tasks SET child_budget=? WHERE task_id=?').run(JSON.stringify(budget), taskId);
  }

  childBudget(taskId: string): ChildRunBudget | null {
    const row = this.database.db.prepare('SELECT child_budget FROM campaign_tasks WHERE task_id=?').get(taskId) as { child_budget: string | null } | undefined;
    return row?.child_budget ? JSON.parse(row.child_budget) as ChildRunBudget : null;
  }

  spec(taskId: string): TaskSpec {
    const row = this.database.db.prepare('SELECT spec FROM campaign_tasks WHERE task_id=?').get(taskId) as { spec: string } | undefined;
    if (!row) throw new Error(`task ${taskId} has no campaign spec`);
    return taskSpecSchema.parse(JSON.parse(row.spec));
  }

  depth(taskId: string): number {
    const row = this.database.db.prepare('SELECT depth FROM campaign_tasks WHERE task_id=?').get(taskId) as { depth: number } | undefined;
    return row?.depth ?? 0;
  }

  /**
   * Live specialist leases in a campaign, including every descendant: descendants
   * share the campaign id, so they consume the same budget. Read from SQLite, so
   * a freshly restarted process sees exactly the same count.
   */
  activeSpecialists(campaignId: string): number {
    const row = this.database.db.prepare(`
      SELECT COUNT(*) AS n FROM leases l
      JOIN campaign_tasks ct ON ct.task_id = l.task_id
      WHERE l.released_at IS NULL AND l.expires_at > ?
        AND ct.campaign_id = ? AND ct.role <> 'coordinator'`).get(this.now(), campaignId) as { n: number };
    return row.n;
  }

  /** Live specialist leases across all campaigns. */
  activeSpecialistsGlobal(): number {
    const row = this.database.db.prepare(`
      SELECT COUNT(*) AS n FROM leases l
      JOIN campaign_tasks ct ON ct.task_id = l.task_id
      WHERE l.released_at IS NULL AND l.expires_at > ? AND ct.role <> 'coordinator'`).get(this.now()) as { n: number };
    return row.n;
  }

  /**
   * Claim a task only if both caps allow it. Returns null when deferred; the
   * task stays pending in the ordinary queue and is retried later. No busy loop,
   * no in-memory waiting list.
   */
  admit(taskId: string, workerId: string): { lease: Lease; spec: TaskSpec } | null {
    const membership = this.database.db.prepare('SELECT campaign_id,role,depth FROM campaign_tasks WHERE task_id=?').get(taskId) as MembershipRow | undefined;
    if (!membership) throw new Error(`task ${taskId} is not campaign work; use the scheduler directly`);

    // A paused, cancelled or finished campaign admits nothing. Read from SQLite
    // on every claim, so pause takes effect for the next claim and survives restart.
    const state = this.stateOf(membership.campaign_id);
    if (state !== 'active' && state !== 'planning') return null;
    // While planning, only the coordinator may run; children do not exist yet.
    if (state === 'planning' && membership.role !== 'coordinator') return null;

    // Integration is earned, not scheduled: without a favourable verdict from a
    // different task, the integrator stays pending and the campaign waits.
    if (membership.role === 'integrator' && this.reviews) {
      const check = this.reviews.canIntegrate(membership.campaign_id, taskId);
      if (!check.allowed) return null;
    }

    const isSpecialist = membership.role !== 'coordinator';
    if (isSpecialist) {
      const campaign = this.campaign(membership.campaign_id);
      if (this.activeSpecialists(campaign.id) >= campaign.workerLimit) return null;
      if (this.activeSpecialistsGlobal() >= this.globalSpecialistLimit) return null;
    }

    const claim = this.scheduler.claimTask(taskId, workerId);
    if (!claim) return null;
    return { lease: claim.lease, spec: this.spec(taskId) };
  }
}
