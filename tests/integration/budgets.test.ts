import { afterEach, describe, expect, test } from 'vitest';
import { BudgetLedger, DEFAULT_LIMITS, describeExhaustion } from '@carls/core';
import { assistant, call, openTest, standardScript, ScriptedProvider, tempProject, type TempProject } from '../fixtures/helpers.js';

const projects: TempProject[] = [];
afterEach(() => { for (const project of projects.splice(0)) project.cleanup(); });

describe('budget ledger keeps estimated and reported separate', () => {
  test('sources are never summed into one indistinguishable number', async () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      const ledger = new BudgetLedger(client.repository);
      ledger.record(run.id, 'input_tokens', 500, 'estimated');
      const totals = ledger.totals(run.id);
      expect(totals.input_tokens.estimated).toBeGreaterThanOrEqual(500);
      // The scripted provider reports usage, so both buckets are populated and
      // remain distinguishable.
      expect(totals.input_tokens.reported).toBeGreaterThan(0);
      expect(totals.input_tokens.estimated).not.toBe(totals.input_tokens.reported);
      expect(totals.tool_calls.measured).toBeGreaterThan(0);
      expect(totals.disk_bytes.measured).toBeGreaterThan(0);
    } finally { client.close(); }
  });

  test('UNKNOWN cost is null, never zero', async () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      const ledger = new BudgetLedger(client.repository);
      const cost = ledger.cost(run.id);
      expect(cost.costKnown).toBe(false);
      expect(cost.costUsd).toBeNull();
      expect(cost.costUsd).not.toBe(0);
      const verdict = ledger.evaluate(run.id, client.repository.run(run.id).budget, 1000);
      expect(verdict.costKnown).toBe(false);
      expect(verdict.costUsd).toBeNull();
    } finally { client.close(); }
  });

  test('cost becomes known only when every token row carries a price', async () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Fix add.', mode: 'accept-edits' });
      const ledger = new BudgetLedger(client.repository);
      ledger.record(run.id, 'input_tokens', 1000, 'provider-reported', { costUsd: 0.01 });
      // One unpriced row already exists from the run, so the total stays unknown.
      expect(ledger.cost(run.id).costKnown).toBe(false);
      // A fresh run with fully priced rows reports a real number.
      const other = client.start({ workspace: project.workspace, objective: 'Second.', mode: 'ask' });
      ledger.record(other.id, 'input_tokens', 1000, 'provider-reported', { costUsd: 0.01 });
      ledger.record(other.id, 'output_tokens', 500, 'provider-reported', { costUsd: 0.02 });
      const priced = ledger.cost(other.id);
      expect(priced.costKnown).toBe(true);
      expect(priced.costUsd).toBeCloseTo(0.03, 6);
    } finally { client.close(); }
  });

  test('a negative or non-finite quantity is refused', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = client.start({ workspace: project.workspace, objective: 'x', mode: 'ask' });
      const ledger = new BudgetLedger(client.repository);
      expect(() => ledger.record(run.id, 'tool_calls', -1, 'measured')).toThrow(/non-negative/);
      expect(() => ledger.record(run.id, 'tool_calls', Number.NaN, 'measured')).toThrow(/non-negative/);
    } finally { client.close(); }
  });
});

describe('warning threshold and exhaustion', () => {
  test('a dimension crosses warning before exhaustion', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = client.start({ workspace: project.workspace, objective: 'x', mode: 'ask' });
      const ledger = new BudgetLedger(client.repository);
      const budget = { ...client.repository.run(run.id).budget, usedToolCalls: 8, maxToolCalls: 10 };
      const verdict = ledger.evaluate(run.id, budget, 1000);
      expect(verdict.exhausted).toBeNull();
      expect(verdict.warnings.map(item => item.dimension)).toContain('toolCalls');
      const atLimit = ledger.evaluate(run.id, { ...budget, usedToolCalls: 10 }, 1000);
      expect(atLimit.exhausted?.dimension).toBe('toolCalls');
      expect(describeExhaustion(atLimit.exhausted!)).toMatch(/Increase the limit and resume/);
    } finally { client.close(); }
  });

  test('unlimited dimensions are reported as unlimited, not as zero-limit', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = client.start({ workspace: project.workspace, objective: 'x', mode: 'ask' });
      const ledger = new BudgetLedger(client.repository);
      const verdict = ledger.evaluate(run.id, client.repository.run(run.id).budget, 0);
      const processes = verdict.statuses.find(item => item.dimension === 'processes')!;
      expect(processes.state).toBe('unlimited');
      expect(processes.limit).toBeNull();
      expect(DEFAULT_LIMITS.warningRatio).toBeGreaterThan(0);
    } finally { client.close(); }
  });

  test('the engine PAUSES on exhaustion and resumes after an operator increase', async () => {
    const project = tempProject(); projects.push(project);
    // TEST DOUBLE: keeps proposing reads so the tool budget is what runs out.
    let turn = 0;
    const provider = new ScriptedProvider(() => { turn++; return assistant('Reading again.', [call(`read-${turn}`, 'fs.list', { path: turn % 2 === 0 ? 'src' : '.' })]); });
    const client = openTest(project, provider);
    try {
      let run = await client.run({ workspace: project.workspace, objective: 'Keep listing.', mode: 'ask', budget: { maxToolCalls: 2, maxTurns: 20 } });
      expect(run.state).toBe('paused');
      const events = client.repository.events.after(run.id, 0, 10_000);
      expect(events.some(event => event.type === 'budget.exhausted')).toBe(true);
      const paused = events.filter(event => event.type === 'run.paused').at(-1)!;
      expect(JSON.stringify(paused)).toContain('Budget exhausted');
      expect(run.budget.usedToolCalls).toBeGreaterThanOrEqual(2);
      // The model cannot raise its own budget.
      for (const actor of ['model', 'engine', '']) {
        expect(() => client.engine.increaseBudget(run.id, { maxToolCalls: 6 }, actor, 'more')).toThrow(/operator/i);
      }
      // An increase must actually increase.
      expect(() => client.engine.increaseBudget(run.id, { maxToolCalls: 1 }, 'operator-1', 'lower')).toThrow(/only be increased/);
      expect(() => client.engine.increaseBudget(run.id, { maxToolCalls: 6 }, 'operator-1', '  ')).toThrow(/reason/i);
      const raised = client.engine.increaseBudget(run.id, { maxToolCalls: 4 }, 'operator-1', 'Operator authorizes more inspection');
      expect(raised.budget.maxToolCalls).toBe(4);
      const after = client.repository.events.after(run.id, 0, 10_000);
      expect(after.some(event => event.type === 'budget.increased')).toBe(true);
      run = await client.resume(run.id);
      expect(run.budget.usedToolCalls).toBeGreaterThan(2);
    } finally { client.close(); }
  });

  test('a warning is emitted once per dimension, not on every turn', async () => {
    const project = tempProject(); projects.push(project);
    let turn = 0;
    const provider = new ScriptedProvider(() => { turn++; return assistant('Listing.', [call(`read-${turn}`, 'fs.list', { path: turn % 2 === 0 ? 'src' : '.' })]); });
    const client = openTest(project, provider);
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'List.', mode: 'ask', budget: { maxToolCalls: 10, maxTurns: 20 } });
      const warnings = client.repository.events.after(run.id, 0, 10_000).filter(event => event.type === 'budget.warning');
      const dimensions = warnings.map(event => event.payload.dimension);
      expect(new Set(dimensions).size).toBe(dimensions.length);
    } finally { client.close(); }
  });
});

describe('steering is distinct from cancellation', () => {
  test('steer records an instruction and leaves the run alive', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = client.start({ workspace: project.workspace, objective: 'Fix add.', mode: 'ask' });
      const steered = client.engine.steer(run.id, 'Prefer the smallest possible diff.', 'operator-1');
      expect(steered.state).toBe(run.state);
      expect(steered.controlRequest).toBeNull();
      const events = client.repository.events.after(run.id, 0, 10_000);
      expect(events.some(event => event.type === 'run.steered')).toBe(true);
      expect(events.some(event => event.type === 'run.cancelled')).toBe(false);
      // Cancel is a different, explicit command.
      const cancelled = client.engine.requestControl(run.id, 'cancel', 'operator-1');
      // With no active worker the cancel is applied immediately and terminally.
      expect(cancelled.state === 'cancelled' || cancelled.controlRequest === 'cancel').toBe(true);
      expect(client.repository.events.after(run.id, 0, 10_000).some(event => event.type === 'run.cancelled' || event.type === 'control.requested')).toBe(true);
    } finally { client.close(); }
  });

  test('the model cannot steer, and an empty instruction is refused', () => {
    const project = tempProject(); projects.push(project);
    const client = openTest(project, new ScriptedProvider(standardScript));
    try {
      const run = client.start({ workspace: project.workspace, objective: 'x', mode: 'ask' });
      for (const actor of ['model', 'engine', '']) expect(() => client.engine.steer(run.id, 'do more', actor)).toThrow(/operator/i);
      expect(() => client.engine.steer(run.id, '   ', 'operator-1')).toThrow(/instruction/i);
    } finally { client.close(); }
  });
});
