import type { ExecutionEvidence, ToolInvocation } from '@carls/contracts';

// Evidence is what the ENGINE recorded, never what the worker says. It is derived
// from the invocation journal so a worker cannot manufacture it by writing prose.
//
// Deliberate limit: the engine only attests that the operator-configured
// validation passed or failed. It does not record individual test names. A worker
// that reports per-test results the engine never observed is making an unverified
// claim, so the canonical name below is the only test the journal can corroborate.

export const CANONICAL_VALIDATION_TEST = 'validation';

/** Invocation states that represent a real execution attempt. */
const EXECUTED_STATES = new Set(['started', 'completed', 'failed', 'unknown']);

export function collectEvidence(invocations: readonly ToolInvocation[]): ExecutionEvidence {
  const invocationIds: string[] = [];
  const modifiedFiles: string[] = [];

  for (const invocation of invocations) {
    // A proposal that was never executed, or a denied call, is not evidence of work.
    if (EXECUTED_STATES.has(invocation.state)) invocationIds.push(invocation.id);
    if (invocation.name === 'fs.patch' && invocation.state === 'completed' && invocation.effects) {
      if (!modifiedFiles.includes(invocation.effects.path)) modifiedFiles.push(invocation.effects.path);
    }
  }

  const tests: ExecutionEvidence['tests'] = [];
  const validations = invocations.filter(invocation => invocation.name === 'validation.run' && invocation.result !== null);
  const last = validations.at(-1);
  if (last?.result) {
    tests.push({
      name: CANONICAL_VALIDATION_TEST,
      status: last.result.ok ? 'passed' : 'failed',
      detail: last.result.summary.slice(0, 4000)
    });
  }

  return { invocationIds, modifiedFiles, tests };
}
