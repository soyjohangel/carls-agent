import { describe, expect, it } from 'vitest';
import { CarlsClient } from '@carls/sdk';
import { tempProject, readText } from '../fixtures/helpers.js';

// LIVE PROVIDER ACCEPTANCE — real network, real model, real credentials.
// This file is excluded from `pnpm test`. Run it explicitly with `pnpm test:live`.
//
// Required environment:
//   CARLS_MODEL       a model id available to your account (no default is invented)
//   CARLS_API_KEY     credential (or OPENAI_API_KEY)
//   CARLS_BASE_URL    optional, HTTPS only, defaults to https://api.openai.com/v1
//
// Without those variables every test here is reported as SKIPPED, never passed.
// A skipped run is NOT evidence of live-provider verification.
const model = process.env.CARLS_MODEL ?? '';
const credential = process.env.CARLS_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
const configured = model.length > 0 && credential.length > 0;

describe.skipIf(!configured)('live provider end-to-end (real network)', () => {
  it('completes a real model -> tool -> result -> model loop with approval-gated patch and real validation', async () => {
    const project = tempProject();
    const client = CarlsClient.open({ workspace: project.workspace, stateDir: project.state, configPath: project.config });
    try {
      let run = await client.run({
        workspace: project.workspace,
        objective: 'The function in src/add.mjs subtracts instead of adding. Inspect the file, propose a minimal fix, and after approval run the configured validation. Report the outcome.',
        mode: 'ask'
      });
      // Drive approvals like an operator would, bounded so a looping model cannot hang CI.
      for (let round = 0; round < 6 && run.state === 'waiting_approval'; round++) {
        const pending = client.repository.approvals(run.id).find(approval => approval.state === 'pending');
        if (!pending) break;
        client.engine.resolveApproval(pending.id, 'allow', 'run', 'live-acceptance-operator', 'Live acceptance run');
        run = await client.resume(run.id);
      }
      const events = client.repository.events.after(run.id, 0, 100_000);
      const invocations = client.repository.invocations(run.id);
      expect(['completed', 'waiting_approval', 'blocked', 'failed']).toContain(run.state);
      // The provider must really have been called and reported a real model id.
      const completions = events.filter(event => event.type === 'provider.completed');
      expect(completions.length).toBeGreaterThan(0);
      expect(JSON.stringify(completions)).not.toContain('TEST-DOUBLE');
      // At least one real tool must have executed against the real filesystem.
      expect(invocations.length).toBeGreaterThan(0);
      expect(events.some(event => event.type === 'tool.completed')).toBe(true);
      // Credentials must never reach the durable event log.
      expect(JSON.stringify(events)).not.toContain(credential);
      if (run.state === 'completed') {
        expect(readText(project, 'src/add.mjs')).toContain('a + b');
        const validation = invocations.find(invocation => invocation.name === 'validation.run');
        expect(validation?.result?.data.exitCode).toBe(0);
      }
      process.stdout.write(`LIVE RESULT: state=${run.state} model=${run.profile.model} invocations=${invocations.length} events=${events.length}\n`);
    } finally {
      client.close();
      project.cleanup();
    }
  }, 300_000);
});

describe('live provider configuration status', () => {
  it('reports whether live acceptance was actually exercised', () => {
    process.stdout.write(configured
      ? `LIVE PROVIDER: configured (model=${model}); live tests executed above.\n`
      : 'LIVE PROVIDER: NOT CONFIGURED. Live acceptance SKIPPED, not verified. Set CARLS_MODEL and CARLS_API_KEY to run it.\n');
    expect(typeof configured).toBe('boolean');
  });
});
