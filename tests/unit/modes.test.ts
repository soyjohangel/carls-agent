import { describe, expect, test } from 'vitest';
import { PRESETS, decide, evaluate, createPolicy, NEVER_IMPLICIT } from '@carls/policy';
import type { Mode, ToolArguments, ToolName } from '@carls/contracts';

const modes: Mode[] = ['plan', 'ask', 'accept-edits', 'auto', 'yolo'];
const readTools: ToolName[] = ['fs.list', 'fs.read', 'fs.search'];

function policyFor(mode: Mode, denyPaths: string[] = [], askPaths: string[] = []) {
  return createPolicy(`policy_${mode}`, 'ws', mode, denyPaths, askPaths);
}
const patchArgs = (path = 'src/add.mjs'): ToolArguments => ({ tool: 'fs.patch', path, expectedHash: 'a'.repeat(64), oldText: 'x', newText: 'y' });

describe('mode × action matrix', () => {
  test('every mode allows the three read tools', () => {
    for (const mode of modes) {
      for (const tool of readTools) {
        expect(PRESETS[mode][tool], `${mode}/${tool}`).toBe('allow');
      }
    }
  });

  test('PLAN is read-only: patches require approval and commands are forbidden', () => {
    const policy = policyFor('plan');
    expect(evaluate(policy, patchArgs(), ['workspace:src/add.mjs']).effect).toBe('ask');
    // Shell/validation is NOT a read: it executes code, so PLAN denies it.
    expect(evaluate(policy, { tool: 'validation.run' }, ['validation:abc']).effect).toBe('deny');
  });

  test('ASK asks for edits and commands', () => {
    const policy = policyFor('ask');
    expect(evaluate(policy, patchArgs(), ['workspace:src/add.mjs']).effect).toBe('ask');
    expect(evaluate(policy, { tool: 'validation.run' }, ['validation:abc']).effect).toBe('ask');
  });

  test('ACCEPT_EDITS allows edits but still asks for commands', () => {
    const policy = policyFor('accept-edits');
    expect(evaluate(policy, patchArgs(), ['workspace:src/add.mjs']).effect).toBe('allow');
    expect(evaluate(policy, { tool: 'validation.run' }, ['validation:abc']).effect).toBe('ask');
  });

  test('AUTO allows edits and the operator-configured command', () => {
    const policy = policyFor('auto');
    expect(evaluate(policy, patchArgs(), ['workspace:src/add.mjs']).effect).toBe('allow');
    expect(evaluate(policy, { tool: 'validation.run' }, ['validation:abc']).effect).toBe('allow');
  });

  test('YOLO allows edits and commands inside scope, but never sensitive config implicitly', () => {
    const policy = policyFor('yolo');
    expect(evaluate(policy, patchArgs(), ['workspace:src/add.mjs']).effect).toBe('allow');
    expect(evaluate(policy, { tool: 'validation.run' }, ['validation:abc']).effect).toBe('allow');
    for (const sensitive of ['AGENTS.md', 'palette.json', 'package.json', '.github/workflows/ci.yml', 'tsconfig.json']) {
      expect(evaluate(policy, patchArgs(sensitive), [`workspace:${sensitive}`]).effect, sensitive).toBe('ask');
    }
  });

  test('every autonomous mode still asks for instructions and security configuration', () => {
    for (const mode of ['accept-edits', 'auto', 'yolo'] as Mode[]) {
      expect(evaluate(policyFor(mode), patchArgs('AGENTS.md'), ['workspace:AGENTS.md']).effect, mode).toBe('ask');
    }
  });
});

describe('precedence: denies and scope beat every mode', () => {
  test('YOLO respects an explicit operator deny', () => {
    const policy = policyFor('yolo', ['src/forbidden.mjs']);
    const decision = evaluate(policy, patchArgs('src/forbidden.mjs'), ['workspace:src/forbidden.mjs']);
    expect(decision.effect).toBe('deny');
    expect(decision.reason).toMatch(/denial/i);
  });

  test('hard-deny credential paths beat YOLO and every other mode', () => {
    for (const mode of modes) {
      for (const path of ['.env', '.git/config', 'secrets.pem', '.ssh/id_rsa']) {
        expect(evaluate(policyFor(mode), patchArgs(path), [`workspace:${path}`]).effect, `${mode}/${path}`).toBe('deny');
      }
    }
  });

  test('resources outside the approved scope are denied in every mode', () => {
    for (const mode of modes) {
      expect(evaluate(policyFor(mode), patchArgs(), ['network:example.com']).effect, mode).toBe('deny');
    }
  });

  test('an operator ask scope escalates even in YOLO', () => {
    const policy = policyFor('yolo', [], ['src/critical/**']);
    expect(evaluate(policy, patchArgs('src/critical/db.mjs'), ['workspace:src/critical/db.mjs']).effect).toBe('ask');
  });

  test('managed restrictions outrank a user authorization', () => {
    const decision = decide({
      managedRestrictions: ['validation.run'], denyPaths: [], inWorkspaceScope: true,
      userAuthorized: true, userDenied: false, mode: 'yolo', tool: 'validation.run', sensitive: false, external: false
    });
    expect(decision.effect).toBe('deny');
    expect(decision.layer).toBe('managed');
  });

  test('an explicit persisted denial outranks a user authorization and the preset', () => {
    const decision = decide({
      denyPaths: [], inWorkspaceScope: true, userAuthorized: true, userDenied: true,
      mode: 'yolo', tool: 'fs.patch', sensitive: false, external: false
    });
    expect(decision.effect).toBe('deny');
    expect(decision.layer).toBe('explicit-deny');
  });

  test('scope outranks a user authorization', () => {
    const decision = decide({
      denyPaths: [], inWorkspaceScope: false, userAuthorized: true, userDenied: false,
      mode: 'yolo', tool: 'fs.patch', sensitive: false, external: false
    });
    expect(decision.effect).toBe('deny');
    expect(decision.layer).toBe('scope');
  });

  test('a user authorization outranks a restrictive preset', () => {
    const decision = decide({
      denyPaths: [], inWorkspaceScope: true, userAuthorized: true, userDenied: false,
      mode: 'ask', tool: 'fs.patch', sensitive: false, external: false
    });
    expect(decision.effect).toBe('allow');
    expect(decision.layer).toBe('user-authorization');
  });

  test('external effects are denied implicitly in EVERY mode, including YOLO', () => {
    for (const mode of modes) {
      const decision = decide({
        denyPaths: [], inWorkspaceScope: true, userAuthorized: false, userDenied: false,
        mode, tool: 'fs.patch', sensitive: false, external: true
      });
      expect(decision.effect, mode).toBe('deny');
      expect(decision.reason).toMatch(/never implicit/i);
    }
  });

  test('the never-implicit list covers publish, deploy, pay, message, credentials and exfiltration', () => {
    for (const action of ['publish', 'deploy', 'pay', 'send-message', 'read-credentials', 'exfiltrate', 'escape-sandbox', 'mass-delete']) {
      expect(NEVER_IMPLICIT).toContain(action);
    }
  });
});

describe('presets are data, not code branches', () => {
  test('every mode has an entry for every declared tool', () => {
    const tools: ToolName[] = ['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run'];
    for (const mode of modes) {
      expect(Object.keys(PRESETS[mode]).sort()).toEqual([...tools].sort());
      for (const tool of tools) expect(['allow', 'ask', 'deny']).toContain(PRESETS[mode][tool]);
    }
  });

  test('a policy records its preset version so an old decision cannot be reused silently', () => {
    expect(policyFor('yolo').presetVersion).toBe(2);
  });
});
