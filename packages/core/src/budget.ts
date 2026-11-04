import type { Repository } from '@carls/storage';
import type { Budget } from '@carls/contracts';

// Budget accounting. Two rules drive the design:
//   1. ESTIMATED and REPORTED quantities are never mixed silently. Every ledger
//      row records its source, so a reader can tell a provider-reported token
//      count from a local estimate.
//   2. UNKNOWN COST IS NOT ZERO. Cost stays null unless a price is actually
//      known; the API surfaces null, never 0, so nobody reads "free".

// Kinds match the migration's CHECK constraint. Process count is read from the
// `processes` table rather than duplicated into the ledger.
export type LedgerKind = 'input_tokens' | 'output_tokens' | 'cached_tokens' | 'tool_calls' | 'wall_ms' | 'disk_bytes';
export type LedgerSource = 'provider-reported' | 'estimated' | 'measured';

export interface BudgetLimits {
  maxTurns: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxReportedTokens: number;
  maxProcesses: number | null;
  maxDiskBytes: number | null;
  /** Fraction of a limit at which a warning is emitted once per dimension. */
  warningRatio: number;
}

export const DEFAULT_LIMITS: BudgetLimits = {
  maxTurns: 12, maxToolCalls: 40, maxDurationMs: 600_000, maxReportedTokens: 200_000,
  maxProcesses: null, maxDiskBytes: null, warningRatio: 0.8
};

export type BudgetDimension = 'turns' | 'toolCalls' | 'durationMs' | 'reportedTokens' | 'processes' | 'diskBytes';

export interface BudgetStatus {
  dimension: BudgetDimension;
  used: number;
  limit: number | null;
  ratio: number | null;
  state: 'ok' | 'warning' | 'exhausted' | 'unlimited';
}

export interface BudgetVerdict {
  exhausted: BudgetStatus | null;
  warnings: BudgetStatus[];
  statuses: BudgetStatus[];
  /** Null means the cost is UNKNOWN, which is deliberately different from zero. */
  costUsd: number | null;
  costKnown: boolean;
}

export class BudgetLedger {
  constructor(private readonly repository: Repository) {}

  record(runId: string, kind: LedgerKind, quantity: number, source: LedgerSource, options: { taskId?: string | null; model?: string | null; costUsd?: number | null } = {}): void {
    if (!Number.isFinite(quantity) || quantity < 0) throw new Error('Budget quantity must be a non-negative finite number');
    this.repository.database.db.prepare(
      'INSERT INTO budget_ledger(run_id,task_id,recorded_at,kind,quantity,source,model,cost_usd) VALUES (?,?,?,?,?,?,?,?)'
    ).run(runId, options.taskId ?? null, new Date().toISOString(), kind, Math.round(quantity), source, options.model ?? null, options.costUsd ?? null);
  }

  totals(runId: string): Record<LedgerKind, { measured: number; reported: number; estimated: number }> {
    const rows = this.repository.database.db.prepare(
      'SELECT kind, source, SUM(quantity) AS total FROM budget_ledger WHERE run_id=? GROUP BY kind, source'
    ).all(runId) as unknown as { kind: LedgerKind; source: LedgerSource; total: number }[];
    const empty = (): { measured: number; reported: number; estimated: number } => ({ measured: 0, reported: 0, estimated: 0 });
    const totals: Record<LedgerKind, { measured: number; reported: number; estimated: number }> = {
      input_tokens: empty(), output_tokens: empty(), cached_tokens: empty(),
      tool_calls: empty(), wall_ms: empty(), disk_bytes: empty()
    };
    for (const row of rows) {
      const bucket = totals[row.kind];
      if (row.source === 'provider-reported') bucket.reported += row.total;
      else if (row.source === 'estimated') bucket.estimated += row.total;
      else bucket.measured += row.total;
    }
    return totals;
  }

  /**
   * Cost is reported only when a price is known. A run with unknown pricing
   * returns null and `costKnown: false` — never 0.
   */
  cost(runId: string): { costUsd: number | null; costKnown: boolean } {
    const row = this.repository.database.db.prepare(
      'SELECT COUNT(*) AS n, SUM(cost_usd) AS total, SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unknown FROM budget_ledger WHERE run_id=? AND kind IN (?,?,?)'
    ).get(runId, 'input_tokens', 'output_tokens', 'cached_tokens') as unknown as { n: number; total: number | null; unknown: number };
    if (row.n === 0 || row.unknown > 0 || row.total === null) return { costUsd: null, costKnown: false };
    return { costUsd: row.total, costKnown: true };
  }

  processCount(runId: string): number {
    const row = this.repository.database.db.prepare('SELECT COUNT(*) AS n FROM processes WHERE run_id=?').get(runId) as unknown as { n: number };
    return row.n;
  }

  evaluate(runId: string, budget: Budget, elapsedMs: number, limits: Partial<BudgetLimits> = {}): BudgetVerdict {
    const config = { ...DEFAULT_LIMITS, ...limits };
    const totals = this.totals(runId);
    const reportedTokens = (budget.reportedInputTokens ?? 0) + (budget.reportedOutputTokens ?? 0);
    const candidates: { dimension: BudgetDimension; used: number; limit: number | null }[] = [
      { dimension: 'turns', used: budget.usedTurns, limit: budget.maxTurns },
      { dimension: 'toolCalls', used: budget.usedToolCalls, limit: budget.maxToolCalls },
      { dimension: 'durationMs', used: elapsedMs, limit: budget.maxDurationMs },
      { dimension: 'reportedTokens', used: reportedTokens, limit: budget.maxReportedTokens },
      { dimension: 'processes', used: this.processCount(runId), limit: config.maxProcesses },
      { dimension: 'diskBytes', used: totals.disk_bytes.measured, limit: config.maxDiskBytes }
    ];
    const statuses: BudgetStatus[] = candidates.map(candidate => {
      if (candidate.limit === null) return { ...candidate, ratio: null, state: 'unlimited' as const };
      const ratio = candidate.limit === 0 ? 1 : candidate.used / candidate.limit;
      const state = candidate.used >= candidate.limit ? 'exhausted' as const : ratio >= config.warningRatio ? 'warning' as const : 'ok' as const;
      return { ...candidate, ratio, state };
    });
    const cost = this.cost(runId);
    return {
      exhausted: statuses.find(status => status.state === 'exhausted') ?? null,
      warnings: statuses.filter(status => status.state === 'warning'),
      statuses,
      costUsd: cost.costUsd,
      costKnown: cost.costKnown
    };
  }
}

export function describeExhaustion(status: BudgetStatus): string {
  return `Budget exhausted: ${status.dimension} reached ${status.used} of ${status.limit ?? 'unlimited'}. Increase the limit and resume to continue.`;
}
