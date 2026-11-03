import { describe, expect, test } from 'vitest';
import { approvalMatches, canonicalArguments, createPolicy, denialMatches, evaluate, matches } from '@carls/policy';
import { toolArgumentsSchema, type Approval } from '@carls/contracts';
const policy = createPolicy('p1', 'w1', 'accept-edits', ['vendor/**'], ['docs/**']);
const args = (path: string) => canonicalArguments(toolArgumentsSchema.parse({ tool: 'fs.patch', path, expectedHash: 'a'.repeat(64), oldText: 'x', newText: 'y' }));
describe('central policy', () => {
  test('hard denies beat presets and operator asks', () => {
    for (const path of ['.env', '.env.local', 'src/.env', '.git/config', '.ssh/id_rsa', 'key.pem', '.npmrc']) expect(evaluate(policy, args(path), [`workspace:${path}`]).effect).toBe('deny');
  });
  test('ACCEPT_EDITS allows ordinary code but asks for instructions, config and validation', () => {
    expect(evaluate(policy, args('src/a.ts'), ['workspace:src/a.ts']).effect).toBe('allow');
    for (const path of ['AGENTS.md', 'package.json', '.github/workflows/ci.yml', 'docs/readme.md']) expect(evaluate(policy, args(path), [`workspace:${path}`]).effect).toBe('ask');
    expect(evaluate(policy, { tool: 'validation.run' }, ['validation:x']).effect).toBe('ask');
    expect(evaluate(policy, args('vendor/a.ts'), ['workspace:vendor/a.ts']).effect).toBe('deny');
  });
  test('ASK asks for patches and validation', () => {
    const ask = createPolicy('p2', 'w1', 'ask', [], []);
    expect(evaluate(ask, args('src/a.ts'), ['workspace:src/a.ts']).effect).toBe('ask');
    expect(evaluate(ask, { tool: 'validation.run' }, ['validation:x']).effect).toBe('ask');
  });
  test('glob matching is segment-aware and normalized', () => {
    expect(matches('src/a.ts', 'src/*.ts')).toBe(true);
    expect(matches('src/deep/a.ts', 'src/*.ts')).toBe(false);
    expect(matches('src/deep/a.ts', 'src/**/*.ts')).toBe(true);
    expect(matches('./src/a.ts', 'src/a.ts')).toBe(true);
    expect(matches('srcXa.ts', 'src/a.ts')).toBe(false);
  });
  test('approval is bound to args, resources, policy, scope and expiry', () => {
    const invocation = { id: 'i1', runId: 'r1', workspaceId: 'w1', name: 'fs.patch', argumentDigest: 'd1', resources: ['workspace:src/a.ts'], policyRevisionId: 'p1' } satisfies Parameters<typeof approvalMatches>[1];
    const approval: Approval = { id: 'a1', runId: 'r1', invocationId: 'i1', workspaceId: 'w1', action: 'fs.patch', argumentDigest: 'd1', resources: ['workspace:src/a.ts'], policyRevisionId: 'p1', state: 'allowed', scope: 'once', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10_000).toISOString(), resolvedAt: null, actorId: 'operator', explanation: null };
    expect(approvalMatches(approval, invocation)).toBe(true);
    expect(approvalMatches({ ...approval, argumentDigest: 'd2' }, invocation)).toBe(false);
    expect(approvalMatches({ ...approval, resources: ['workspace:src/b.ts'] }, invocation)).toBe(false);
    expect(approvalMatches({ ...approval, policyRevisionId: 'p2' }, invocation)).toBe(false);
    expect(approvalMatches({ ...approval, expiresAt: new Date(Date.now() - 1).toISOString() }, invocation)).toBe(false);
    expect(approvalMatches(approval, { ...invocation, id: 'i2' })).toBe(false);
    expect(approvalMatches({ ...approval, scope: 'run' }, { ...invocation, id: 'i2' })).toBe(true);
    expect(approvalMatches({ ...approval, scope: 'workspace' }, { ...invocation, id: 'i2', runId: 'r2' })).toBe(true);
    expect(denialMatches({ ...approval, state: 'denied', scope: 'run' }, { ...invocation, id: 'i2' })).toBe(true);
    expect(denialMatches({ ...approval, state: 'allowed' }, invocation)).toBe(false);
  });
});
