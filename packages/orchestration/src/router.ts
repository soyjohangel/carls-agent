// Complexity router. Its only job is to decide whether a task needs a team.
// The default is a single worker: a team must be justified by the work, and an
// operator override always wins and is always recorded.

export type ExecutionPath = 'fast' | 'campaign';

export interface RoutingSignals {
  /** Files the objective is expected to touch. */
  estimatedFiles: number;
  /** Independent sub-objectives that must all complete. */
  dependencyCount: number;
  /** A separate reviewer is required before integration. */
  requiresReview: boolean;
  /** The work spans more than one module or package. */
  crossesModules: boolean;
  /** Expected tool calls for the whole objective. */
  estimatedToolCalls: number;
}

export interface RoutingInput {
  objective: string;
  signals?: Partial<RoutingSignals>;
  /** Explicit operator choice. Null/undefined means "decide for me". */
  override?: ExecutionPath | null;
}

export interface RoutingDecision {
  path: ExecutionPath;
  /** Specialist workers to admit. Fast path is always exactly 1. */
  workerCount: number;
  reasons: string[];
  overridden: boolean;
  score: number;
}

export const MAX_SPECIALISTS = 3;

const DEFAULT_SIGNALS: RoutingSignals = {
  estimatedFiles: 1, dependencyCount: 0, requiresReview: false, crossesModules: false, estimatedToolCalls: 4
};

/**
 * Two or more independent complexity signals justify a campaign. One signal
 * alone does not: a large single-file edit is still one worker's job.
 */
export function routeTask(input: RoutingInput): RoutingDecision {
  if (input.objective.trim().length === 0) throw new Error('objective must not be empty');
  const signals = { ...DEFAULT_SIGNALS, ...input.signals };
  const reasons: string[] = [];
  let score = 0;

  if (signals.estimatedFiles > 3) { score += 1; reasons.push(`touches ~${String(signals.estimatedFiles)} files (>3)`); }
  if (signals.dependencyCount > 0) { score += 1; reasons.push(`${String(signals.dependencyCount)} dependent sub-objective(s)`); }
  if (signals.requiresReview) { score += 1; reasons.push('independent review required'); }
  if (signals.crossesModules) { score += 1; reasons.push('spans multiple modules'); }
  if (signals.estimatedToolCalls > 12) { score += 1; reasons.push(`~${String(signals.estimatedToolCalls)} tool calls (>12)`); }

  if (input.override === 'fast' || input.override === 'campaign') {
    const path = input.override;
    return {
      path,
      workerCount: path === 'fast' ? 1 : Math.min(MAX_SPECIALISTS, Math.max(2, score)),
      reasons: [`operator override: ${path}`, ...reasons],
      overridden: true,
      score
    };
  }

  if (score < 2) {
    return {
      path: 'fast',
      workerCount: 1,
      reasons: reasons.length === 0 ? ['single straightforward objective; no team needed', ...reasons] : ['only one complexity signal; a team would add coordination cost', ...reasons],
      overridden: false,
      score
    };
  }

  return {
    path: 'campaign',
    workerCount: Math.min(MAX_SPECIALISTS, Math.max(2, score)),
    reasons,
    overridden: false,
    score
  };
}
