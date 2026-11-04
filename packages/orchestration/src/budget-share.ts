import type { CampaignBudget, TaskBudget } from '@carls/contracts';

// Each child gets its own bounded share of the campaign budget. The share is
// enforced by the ENGINE as the child run's budget, which already pauses a run on
// exhaustion (Phase 2 semantics). That is why a child running out of budget stops
// itself and cannot eat its siblings' allowance.
//
// Floor division guarantees the invariant that matters:
//     childCount * floor(limit / childCount) <= limit
// Rounding up, or handing every child the full campaign limit, would not.

export interface ChildRunBudget {
  maxTurns: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxReportedTokens: number;
}

/** Conservative per-child caps used when the campaign leaves a dimension unlimited. */
export const DEFAULT_CHILD_CAPS: ChildRunBudget = {
  maxTurns: 12, maxToolCalls: 40, maxDurationMs: 600_000, maxReportedTokens: 200_000
};

export class BudgetShareError extends Error {}

function share(limit: number | null, children: number, fallback: number, dimension: string): number {
  if (limit === null) return fallback;
  const portion = Math.floor(limit / children);
  if (portion < 1) {
    throw new BudgetShareError(`campaign ${dimension} budget ${String(limit)} cannot be split across ${String(children)} children; each would get less than one unit`);
  }
  return Math.min(portion, fallback);
}

/**
 * Derive the per-child allowance. `maxTurns` is not a campaign dimension, so it
 * keeps its conservative default; the three shared dimensions are divided.
 */
export function deriveChildBudget(campaign: CampaignBudget, childCount: number): ChildRunBudget {
  if (!Number.isInteger(childCount) || childCount < 1) throw new BudgetShareError('childCount must be a positive integer');
  return {
    maxTurns: DEFAULT_CHILD_CAPS.maxTurns,
    maxToolCalls: share(campaign.maxToolCalls, childCount, DEFAULT_CHILD_CAPS.maxToolCalls, 'tool calls'),
    maxDurationMs: share(campaign.maxWallMs, childCount, DEFAULT_CHILD_CAPS.maxDurationMs, 'wall time'),
    maxReportedTokens: share(campaign.maxTokens, childCount, DEFAULT_CHILD_CAPS.maxReportedTokens, 'tokens')
  };
}

/** The TaskSpec budget mirrors the run budget so the contract and the engine agree. */
export function childTaskBudget(budget: ChildRunBudget): TaskBudget {
  return {
    maxTurns: budget.maxTurns,
    maxToolCalls: budget.maxToolCalls,
    maxWallMs: budget.maxDurationMs,
    maxTokens: budget.maxReportedTokens
  };
}

/** Verifiable invariant used by tests and by the campaign start path. */
export function sharesRespectCampaign(campaign: CampaignBudget, childCount: number, budget: ChildRunBudget): boolean {
  const pairs: [number | null, number][] = [
    [campaign.maxToolCalls, budget.maxToolCalls],
    [campaign.maxWallMs, budget.maxDurationMs],
    [campaign.maxTokens, budget.maxReportedTokens]
  ];
  return pairs.every(([limit, portion]) => limit === null || portion * childCount <= limit);
}
