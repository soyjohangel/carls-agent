import { describe, expect, test } from 'vitest';
import { collectEvidence, CANONICAL_VALIDATION_TEST } from '@carls/orchestration';
import type { ToolInvocation } from '@carls/contracts';

// Evidence must come from the journal, and only from work that really happened.

const hash = 'a'.repeat(64);

function invocation(overrides: Partial<ToolInvocation> & { id: string; name: ToolInvocation['name'] }): ToolInvocation {
  return {
    runId: 'run1', callId: `call_${overrides.id}`,
    arguments: { tool: overrides.name, path: '.' } as ToolInvocation['arguments'],
    argumentDigest: hash, resources: [], state: 'completed', policyRevisionId: 'policy1',
    result: null, pid: null, effects: null,
    createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    ...overrides
  };
}

function result(ok: boolean, summary: string): ToolInvocation['result'] {
  return { ok, summary, data: {}, artifactIds: [], truncated: false, durationMs: 1 };
}

describe('execution evidence collection', () => {
  test('a proposal that never executed is not evidence of work', () => {
    const evidence = collectEvidence([
      invocation({ id: 'proposed', name: 'fs.patch', state: 'proposed' }),
      invocation({ id: 'denied', name: 'fs.patch', state: 'denied' }),
      invocation({ id: 'ran', name: 'fs.read', state: 'completed' })
    ]);
    expect(evidence.calls.filter(call => call.state === 'completed').map(call => call.callId)).toEqual(['call_ran']);
    // Denied and proposed calls are still reported, so the gate can distinguish
    // "never recorded" from "recorded but never executed".
    expect(evidence.calls.map(call => call.state)).toEqual(['proposed', 'denied', 'completed']);
  });

  test('only completed patches with recorded effects count as modified files', () => {
    const evidence = collectEvidence([
      invocation({ id: 'p1', name: 'fs.patch', state: 'completed', effects: { path: 'src/a.mjs', beforeHash: hash, afterHash: hash, diffArtifactId: 'd1' } }),
      invocation({ id: 'p2', name: 'fs.patch', state: 'failed', effects: { path: 'src/b.mjs', beforeHash: hash, afterHash: hash, diffArtifactId: 'd2' } }),
      invocation({ id: 'p3', name: 'fs.patch', state: 'completed', effects: null })
    ]);
    expect(evidence.modifiedFiles).toEqual(['src/a.mjs']);
  });

  test('duplicate modifications of the same path are recorded once', () => {
    const effects = { path: 'src/a.mjs', beforeHash: hash, afterHash: hash, diffArtifactId: 'd1' };
    const evidence = collectEvidence([
      invocation({ id: 'p1', name: 'fs.patch', effects }),
      invocation({ id: 'p2', name: 'fs.patch', effects })
    ]);
    expect(evidence.modifiedFiles).toEqual(['src/a.mjs']);
  });

  test('the journal attests one canonical validation, not invented per-test names', () => {
    const evidence = collectEvidence([
      invocation({ id: 'v1', name: 'validation.run', result: result(false, 'first attempt failed') }),
      invocation({ id: 'v2', name: 'validation.run', result: result(true, 'operator-configured test passed') })
    ]);
    expect(evidence.tests).toHaveLength(1);
    expect(evidence.tests[0]?.name).toBe(CANONICAL_VALIDATION_TEST);
    expect(evidence.tests[0]?.status).toBe('passed');
  });

  test('a failed validation is recorded as failed, never omitted', () => {
    const evidence = collectEvidence([invocation({ id: 'v', name: 'validation.run', result: result(false, 'boom') })]);
    expect(evidence.tests[0]?.status).toBe('failed');
  });

  test('no validation means no test evidence at all', () => {
    expect(collectEvidence([invocation({ id: 'r', name: 'fs.read' })]).tests).toEqual([]);
    expect(collectEvidence([]).tests).toEqual([]);
  });

  test('an empty journal produces empty evidence, so a completed claim cannot be corroborated', () => {
    const evidence = collectEvidence([]);
    expect(evidence).toEqual({ calls: [], modifiedFiles: [], tests: [] });
  });
});
