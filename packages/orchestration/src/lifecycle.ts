import { campaignStateSchema, campaignBudgetSchema, type CampaignState, type CampaignBudget } from '@carls/contracts';
import type { Database } from '@carls/storage';
import type { Scheduler } from '@carls/scheduler';

// Campaign lifecycle. State lives in SQLite, never in memory, so a restarted
// daemon resumes with the same campaign state and the same occupancy.
//
// This module changes TASK state and reports which RUNS the caller must control.
// It deliberately does not call the engine: run transitions belong to the engine,
// which enforces the run state machine (for example blocked -> paused is illegal).

export { campaignStateSchema, campaignBudgetSchema };
export type { CampaignState, CampaignBudget };

export type CampaignBudgetDimension = 'toolCalls' | 'tokens' | 'wallMs' | 'diskBytes';

export interface CampaignBudgetStatus {
  dimension: CampaignBudgetDimension;
  used: number;
  limit: number | null;
  ratio: number | null;
  state: 'ok' | 'warning' | 'exhausted' | 'unlimited';
}

export interface CampaignBudgetVerdict {
  statuses: CampaignBudgetStatus[];
  exhausted: CampaignBudgetDimension[];
  /** Sum of priced rows only; null when any contributing row has no price. */
  costUsd: number | null;
  costKnown: boolean;
}

export const CAMPAIGN_WARNING_RATIO = 0.8;

const TERMINAL_TASK_STATES = ['completed', 'failed', 'cancelled'] as const;

interface RunTaskRow { task_id: string; run_id: string; state: string; role: string }

export class CampaignLifecycle {
  constructor(private readonly database: Database, private readonly scheduler: Scheduler, private readonly now: () => number = () => Date.now()) {}

  state(campaignId: string): CampaignState {
    const row = this.database.db.prepare('SELECT state FROM campaigns WHERE id=?').get(campaignId) as { state: string } | undefined;
    if (!row) throw new Error(`campaign not found: ${campaignId}`);
    return campaignStateSchema.parse(row.state);
  }

  budget(campaignId: string): CampaignBudget {
    const row = this.database.db.prepare('SELECT budget FROM campaigns WHERE id=?').get(campaignId) as { budget: string } | undefined;
    if (!row) throw new Error(`campaign not found: ${campaignId}`);
    return campaignBudgetSchema.parse(JSON.parse(row.budget));
  }

  pauseReason(campaignId: string): string | null {
    const row = this.database.db.prepare('SELECT pause_reason FROM campaigns WHERE id=?').get(campaignId) as { pause_reason: string | null } | undefined;
    return row?.pause_reason ?? null;
  }

  setState(campaignId: string, state: CampaignState, reason: string | null = null): void {
    this.database.db.prepare('UPDATE campaigns SET state=?, pause_reason=?, updated_at=? WHERE id=?')
      .run(state, reason, new Date(this.now()).toISOString(), campaignId);
  }

  /** Every task in the campaign, with its owning run. */
  members(campaignId: string): { taskId: string; runId: string; state: string; role: string }[] {
    const rows = this.database.db.prepare(`
      SELECT ct.task_id, t.run_id, t.state, ct.role
      FROM campaign_tasks ct JOIN tasks t ON t.id = ct.task_id
      WHERE ct.campaign_id = ? ORDER BY ct.wave, ct.rowid`).all(campaignId) as unknown as RunTaskRow[];
    return rows.map(row => ({ taskId: row.task_id, runId: row.run_id, state: row.state, role: row.role }));
  }

  childRunIds(campaignId: string): string[] {
    return this.members(campaignId).filter(member => member.role !== 'coordinator').map(member => member.runId);
  }

  allRunIds(campaignId: string): string[] {
    return [...new Set(this.members(campaignId).map(member => member.runId))];
  }

  /**
   * Aggregate the campaign budget from the existing append-only ledger across
   * every member run. Nothing is double counted: the ledger is the single source.
   */
  budgetVerdict(campaignId: string): CampaignBudgetVerdict {
    const runIds = this.allRunIds(campaignId);
    const limits = this.budget(campaignId);
    const totals: Record<CampaignBudgetDimension, number> = { toolCalls: 0, tokens: 0, wallMs: 0, diskBytes: 0 };
    let cost = 0;
    let costKnown = true;
    let sawRow = false;

    if (runIds.length > 0) {
      const placeholders = runIds.map(() => '?').join(',');
      const rows = this.database.db.prepare(`
        SELECT kind, SUM(quantity) AS quantity, SUM(cost_usd) AS cost, SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
        FROM budget_ledger WHERE run_id IN (${placeholders}) GROUP BY kind`).all(...runIds) as unknown as
        { kind: string; quantity: number; cost: number | null; unpriced: number }[];
      for (const row of rows) {
        sawRow = true;
        if (row.kind === 'tool_calls') totals.toolCalls += row.quantity;
        else if (row.kind === 'wall_ms') totals.wallMs += row.quantity;
        else if (row.kind === 'disk_bytes') totals.diskBytes += row.quantity;
        else if (row.kind === 'input_tokens' || row.kind === 'output_tokens' || row.kind === 'cached_tokens') totals.tokens += row.quantity;
        if (row.unpriced > 0) costKnown = false;
        else cost += row.cost ?? 0;
      }
    }

    const pairs: [CampaignBudgetDimension, number | null][] = [
      ['toolCalls', limits.maxToolCalls], ['tokens', limits.maxTokens],
      ['wallMs', limits.maxWallMs], ['diskBytes', limits.maxDiskBytes]
    ];
    const statuses: CampaignBudgetStatus[] = pairs.map(([dimension, limit]) => {
      const used = totals[dimension];
      if (limit === null) return { dimension, used, limit: null, ratio: null, state: 'unlimited' };
      const ratio = used / limit;
      const state = used >= limit ? 'exhausted' : ratio >= CAMPAIGN_WARNING_RATIO ? 'warning' : 'ok';
      return { dimension, used, limit, ratio, state };
    });

    return {
      statuses,
      exhausted: statuses.filter(status => status.state === 'exhausted').map(status => status.dimension),
      costUsd: sawRow && costKnown ? cost : null,
      costKnown: sawRow && costKnown
    };
  }

  /**
   * Pause the campaign. Admission stops immediately because `admit` reads this
   * state. Pending tasks stay pending (they are not cancelled); the caller pauses
   * the runs returned here through the engine.
   */
  pause(campaignId: string, reason: string): { runsToPause: string[] } {
    const current = this.state(campaignId);
    if (current === 'cancelled' || current === 'completed' || current === 'failed') {
      throw new Error(`campaign ${campaignId} is ${current} and cannot be paused`);
    }
    this.setState(campaignId, 'paused', reason);
    const runsToPause = this.members(campaignId)
      .filter(member => member.state === 'running' || member.state === 'pending')
      .map(member => member.runId);
    return { runsToPause: [...new Set(runsToPause)] };
  }

  /** Resume admission. The caller resumes the returned runs through the engine. */
  resume(campaignId: string): { runsToResume: string[] } {
    const current = this.state(campaignId);
    if (current !== 'paused') throw new Error(`campaign ${campaignId} is ${current}; only a paused campaign can be resumed`);
    this.setState(campaignId, this.hasChildren(campaignId) ? 'active' : 'planning', null);
    const runsToResume = this.members(campaignId)
      .filter(member => member.state === 'pending' || member.state === 'running')
      .map(member => member.runId);
    return { runsToResume: [...new Set(runsToResume)] };
  }

  /**
   * Cancel the campaign and stop its children. Tasks that are still pending or
   * blocked are cancelled through the scheduler (which refuses to touch running
   * or terminal tasks); running children are returned for engine cancellation.
   */
  cancel(campaignId: string, reason: string): { runsToCancel: string[]; tasksCancelled: string[] } {
    const current = this.state(campaignId);
    if (current === 'cancelled') return { runsToCancel: [], tasksCancelled: [] };
    if (current === 'completed' || current === 'failed') throw new Error(`campaign ${campaignId} is ${current} and cannot be cancelled`);
    this.setState(campaignId, 'cancelled', reason);

    const tasksCancelled: string[] = [];
    const runsToCancel: string[] = [];
    for (const member of this.members(campaignId)) {
      if (member.state === 'pending' || member.state === 'blocked') {
        this.scheduler.cancel(member.taskId);
        tasksCancelled.push(member.taskId);
      } else if (member.state === 'running') {
        runsToCancel.push(member.runId);
      }
    }
    // Children that are paused/waiting runs still need an explicit cancel.
    for (const member of this.members(campaignId)) {
      if (!TERMINAL_TASK_STATES.includes(member.state as typeof TERMINAL_TASK_STATES[number]) && !runsToCancel.includes(member.runId)) {
        runsToCancel.push(member.runId);
      }
    }
    return { runsToCancel: [...new Set(runsToCancel)], tasksCancelled };
  }

  hasChildren(campaignId: string): boolean {
    return this.members(campaignId).some(member => member.role !== 'coordinator');
  }

  /** True when every child reached a terminal task state. */
  childrenSettled(campaignId: string): boolean {
    const children = this.members(campaignId).filter(member => member.role !== 'coordinator');
    if (children.length === 0) return false;
    return children.every(member => TERMINAL_TASK_STATES.includes(member.state as typeof TERMINAL_TASK_STATES[number]));
  }

  /** Settle a finished campaign. A campaign with any failed child is failed. */
  settleIfDone(campaignId: string): CampaignState {
    const current = this.state(campaignId);
    if (current !== 'active') return current;
    if (!this.childrenSettled(campaignId)) return current;
    const children = this.members(campaignId).filter(member => member.role !== 'coordinator');
    const failed = children.some(member => member.state === 'failed');
    const next: CampaignState = failed ? 'failed' : 'completed';
    this.setState(campaignId, next, failed ? 'one or more child tasks failed' : null);
    return next;
  }
}
