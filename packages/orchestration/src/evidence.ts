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

export function isExecutedState(state: string): boolean {
  return EXECUTED_STATES.has(state);
}

export function collectEvidence(invocations: readonly ToolInvocation[]): ExecutionEvidence {
  // Every journalled call is reported, INCLUDING denied and proposed ones, so the
  // validator can tell "never recorded" apart from "recorded but never executed".
  // Both reject a claim, but they are different facts and deserve different reasons.
  const calls = invocations.map(invocation => ({
    callId: invocation.callId,
    invocationId: invocation.id,
    tool: invocation.name,
    state: invocation.state
  }));

  const modifiedFiles: string[] = [];
  for (const invocation of invocations) {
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

  return { calls, modifiedFiles, tests };
}

/**
 * Read compatibility for results persisted before callId existed. An old
 * `invocationId` is resolved to the callId the journal recorded for it. When it
 * cannot be resolved the value is carried through unchanged so the gate rejects
 * it as an unknown call rather than silently accepting it.
 */
export function normalizeWorkerResult(raw: unknown, evidence: ExecutionEvidence): { value: unknown; migrated: number } {
  if (typeof raw !== 'object' || raw === null) return { value: raw, migrated: 0 };
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record['commandsRun'])) return { value: raw, migrated: 0 };

  const byInvocationId = new Map(evidence.calls.map(call => [call.invocationId, call.callId]));
  let migrated = 0;
  const commandsRun = (record['commandsRun'] as unknown[]).map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return entry;
    const command = entry as Record<string, unknown>;
    if (typeof command['callId'] === 'string' || typeof command['invocationId'] !== 'string') return entry;
    const legacy = command['invocationId'];
    const { invocationId: _drop, ...rest } = command;
    void _drop;
    migrated += 1;
    return { ...rest, callId: byInvocationId.get(legacy) ?? legacy };
  });

  return { value: { ...record, commandsRun }, migrated };
}
