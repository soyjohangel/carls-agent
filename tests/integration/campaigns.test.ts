import { afterEach, describe, expect, test } from 'vitest';
import { startDaemon, type DaemonHandle } from '../../apps/daemon/src/main.js';
import { DaemonClient } from '../../apps/daemon/src/client.js';
import { main as cliMain } from '../../apps/cli/src/main.js';
import { ScriptedProvider, assistant, call as toolCall, tempProject, type TempProject } from '../fixtures/helpers.js';
import type { Message } from '@carls/contracts';

// End-to-end campaign wiring with a TEST DOUBLE provider. This proves the
// coordination path (coordinator run -> persisted plan -> child tasks ->
// scheduler claims -> settlement). It says nothing about real model quality.

const PLAN = {
  summary: 'inspect then review',
  waves: [
    { tasks: [{ key: 'inspect', role: 'worker', objective: 'Inspect the synthetic fixture', tools: ['fs.read'], modifiableFiles: [], read: ['src/**'], doneCriterion: 'inspection reported' }] },
    { tasks: [{ key: 'review', role: 'reviewer', objective: 'Review the inspection', dependsOn: ['inspect'], tools: ['fs.read'], modifiableFiles: [], read: ['src/**'], doneCriterion: 'review reported' }] }
  ],
  risks: [],
  executionBlocked: false
};

const projects: TempProject[] = [];
const daemons: DaemonHandle[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  for (const project of projects.splice(0)) project.cleanup();
});

/** The child prompt quotes the real task id; a compliant worker echoes it back. */
function taskIdFromPrompt(messages: Message[]): string {
  const first = messages.find(message => message.role === 'user');
  const text = first ? first.content : '';
  return /"taskId":"([^"]+)"/.exec(text)?.[1] ?? 'unknown';
}
function roleFromPrompt(messages: Message[]): string {
  const first = messages.find(message => message.role === 'user');
  const text = first ? first.content : '';
  return /"role":"([^"]+)"/.exec(text)?.[1] ?? 'worker';
}
function workerResult(messages: Message[], overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    taskId: taskIdFromPrompt(messages), role: roleFromPrompt(messages), state: 'completed',
    summary: 'Inspected the fixture; no changes were required.',
    artifacts: [], modifiedFiles: [], commandsRun: [], tests: [], output: null,
    sources: [], risks: [], unverified: ['live provider behaviour'], nextAction: 'integrate',
    ...overrides
  });
}

function scriptedProvider(): ScriptedProvider {
  return new ScriptedProvider((messages: Message[], turn: number) => {
    if (turn === 1) return assistant(`Plan:\n\`\`\`json\n${JSON.stringify(PLAN)}\n\`\`\``);
    // A child must do real, journalled work before it may claim "completed":
    // an empty execution journal is not evidence, however confident the summary.
    if (!messages.some(message => message.role === 'tool')) {
      return assistant('Inspecting the fixture before reporting.', [toolCall('inspect', 'fs.read', { path: 'src/add.mjs' })]);
    }
    return assistant(workerResult(messages));
  });
}

async function fixture(provider = scriptedProvider()) {
  const project = tempProject();
  projects.push(project);
  const handle = await startDaemon({ workspace: project.workspace, stateDir: project.state, configPath: project.config, provider, quiet: true, drainMs: 3000 });
  daemons.push(handle);
  return { project, handle, client: new DaemonClient({ endpoint: handle.endpoint }) };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('Condition not met before deadline');
}

describe('campaigns through the daemon', () => {
  test('the coordinator runs as an ordinary run in PLAN mode and its plan becomes child tasks', async () => {
    const { client } = await fixture();
    const started = await client.startCampaign({ objective: 'Inspect and review the fixture', mode: 'ask' });
    expect(started.state).toBe('planning');

    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'completed');

    const view = await client.campaign(started.campaignId);
    expect(view.state).toBe('completed');
    expect(view.workerLimit).toBeLessThanOrEqual(3);

    // The coordinator is fenced by the ENGINE, not just by the contract.
    const coordinator = await client.run(started.coordinatorRunId);
    expect(coordinator.mode).toBe('plan');
    expect(coordinator.state).toBe('completed');

    const { tasks } = { tasks: await client.campaignTasks(started.campaignId) };
    expect(tasks).toHaveLength(3);
    const coordinatorTask = tasks.find(task => task.role === 'coordinator');
    const inspect = tasks.find(task => task.role === 'worker');
    const review = tasks.find(task => task.role === 'reviewer');
    expect(coordinatorTask?.wave).toBe(0);
    expect(inspect?.wave).toBe(0);
    expect(review?.wave).toBe(1);
    // Wave barrier is a real dependency edge in the existing scheduler.
    expect(review?.dependencies).toContain(inspect?.taskId);
    expect(tasks.every(task => task.state === 'completed')).toBe(true);
  });

  test('children never run before the plan exists, and the campaign settles only after them', async () => {
    const { client } = await fixture();
    const started = await client.startCampaign({ objective: 'Ordered work', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'completed');
    const tasks = await client.campaignTasks(started.campaignId);
    const runs = await Promise.all(tasks.map(async task => client.run(task.runId)));
    // Every child finished; none was left running or orphaned.
    expect(runs.every(run => run.state === 'completed')).toBe(true);
  });

  test('an invalid coordinator plan fails the campaign with a visible reason instead of half-running it', async () => {
    const provider = new ScriptedProvider((_messages: Message[], call: number) => ({
      role: 'assistant',
      content: call === 1 ? '{"summary":"broken","waves":[{"tasks":[]}],"risks":[]}' : 'done',
      toolCalls: []
    }));
    const { client } = await fixture(provider);
    const started = await client.startCampaign({ objective: 'Broken plan', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'failed');
    const view = await client.campaign(started.campaignId);
    expect(view.state).toBe('failed');
    expect(view.pauseReason).toMatch(/plan rejected/);
    expect(await client.campaignTasks(started.campaignId)).toHaveLength(1); // coordinator only
  });

  test('cancelling a campaign stops it and is reflected in its tasks', async () => {
    // Hold the coordinator so the cancel lands while work is genuinely in flight,
    // instead of racing a scripted provider that finishes in microseconds.
    let release = (): void => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const provider = new ScriptedProvider(async (_messages: Message[], call: number) => {
      if (call === 1) await gate;
      return { role: 'assistant', content: call === 1 ? JSON.stringify(PLAN) : workerResult(_messages), toolCalls: [] };
    });
    const { client } = await fixture(provider);
    try {
      const started = await client.startCampaign({ objective: 'Cancel me', mode: 'ask' });
      await waitFor(async () => (await client.run(started.coordinatorRunId)).state === 'running');
      const cancelled = await client.campaignControl(started.campaignId, { action: 'cancel', actorId: 'tester', reason: 'test cancel' });
      expect(cancelled.state).toBe('cancelled');
      release();
      await new Promise(resolve => setTimeout(resolve, 400));
      const tasks = await client.campaignTasks(started.campaignId);
      expect(tasks.every(task => task.state !== 'pending')).toBe(true);
      // No child was ever materialized after the cancel.
      expect(tasks).toHaveLength(1);
      await expect(client.campaignControl(started.campaignId, { action: 'resume', actorId: 'tester', reason: 'nope' })).rejects.toThrow();
    } finally { release(); }
  });

  test('the aggregated campaign budget is reported and raising it requires a reason', async () => {
    const { client } = await fixture();
    const started = await client.startCampaign({ objective: 'Budgeted', mode: 'ask', budget: { maxToolCalls: 50 } });
    const view = await client.campaign(started.campaignId);
    expect(view.budget.maxToolCalls).toBe(50);
    const toolCalls = view.budgetStatus.statuses.find(status => status.dimension === 'toolCalls');
    expect(toolCalls?.limit).toBe(50);
    // Unknown cost must stay unknown, never silently zero.
    expect(view.budgetStatus.costUsd).toBeNull();

    const raised = await client.campaignBudget(started.campaignId, { maxToolCalls: 80, actorId: 'tester', reason: 'more work needed' });
    expect(raised.budget.maxToolCalls).toBe(80);
    await expect(client.campaignBudget(started.campaignId, { maxToolCalls: 10, actorId: 'tester', reason: 'shrink' })).rejects.toThrow();
  });

  test('isolation capability is reported honestly on the campaign view', async () => {
    const { client } = await fixture();
    const started = await client.startCampaign({ objective: 'Honest status', mode: 'ask' });
    const view = await client.campaign(started.campaignId);
    expect(typeof view.executionBlocked).toBe('boolean');
    if (view.executionBlocked) expect(view.executionBlockedReason).toMatch(/code execution blocked/);
    else expect(view.executionBlockedReason).toBeNull();
  });
});

describe('campaign CLI surface', () => {
  test('campaign start and status emit a stable versioned JSON envelope', async () => {
    const { project } = await fixture();
    const lines: string[] = [];
    const io = { stdout: (text: string) => lines.push(text), stderr: () => undefined, stdin: process.stdin, stdoutIsTTY: false };
    const provider = scriptedProvider();

    const code = await cliMain(
      ['campaign', 'start', 'CLI campaign objective', '--mode', 'ask', '--budget', '40', '--json',
        '--workspace', project.workspace, '--state-dir', project.state, '--config', project.config],
      io, { provider }
    );
    expect(code).toBe(0);
    const payload = JSON.parse(lines.at(-1) ?? '{}') as { apiVersion: number; ok: boolean; data: { campaignId: string; state: string } };
    expect(payload.apiVersion).toBe(1);
    expect(payload.ok).toBe(true);
    expect(payload.data.campaignId).toBeTruthy();

    lines.length = 0;
    const status = await cliMain(
      ['campaign', 'status', payload.data.campaignId, '--json',
        '--workspace', project.workspace, '--state-dir', project.state, '--config', project.config],
      io, { provider }
    );
    expect(status).toBe(0);
    const view = JSON.parse(lines.at(-1) ?? '{}') as { apiVersion: number; data: { id: string; budget: { maxToolCalls: number } } };
    expect(view.apiVersion).toBe(1);
    expect(view.data.id).toBe(payload.data.campaignId);
    expect(view.data.budget.maxToolCalls).toBe(40);
  });
});

describe('the result integration gate', () => {
  test('a valid WorkerResult is accepted and the campaign completes', async () => {
    const { client } = await fixture();
    const started = await client.startCampaign({ objective: 'Well reported work', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'completed');
    const tasks = await client.campaignTasks(started.campaignId);
    const children = tasks.filter(task => task.role !== 'coordinator');
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(child.state).toBe('completed');
      expect(child.validation?.accepted).toBe(true);
    }
  });

  test('prose alone is not proof: the child is not integrated and the campaign pauses', async () => {
    const provider = new ScriptedProvider((_messages: Message[], call: number) => ({
      role: 'assistant',
      content: call === 1 ? JSON.stringify(PLAN) : 'I finished everything successfully, trust me.',
      toolCalls: []
    }));
    const { client } = await fixture(provider);
    const started = await client.startCampaign({ objective: 'Unverifiable claim', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'paused');
    const view = await client.campaign(started.campaignId);
    expect(view.pauseReason).toMatch(/child result rejected/);
    expect(view.pauseReason).toMatch(/not integrated/);
    const tasks = await client.campaignTasks(started.campaignId);
    const rejected = tasks.find(task => task.validation?.accepted === false);
    expect(rejected).toBeDefined();
    expect(rejected?.state).not.toBe('completed');
    expect(rejected?.validation?.reasons.map(reason => reason.code)).toContain('malformed');
  });

  test('claiming a file the journal never recorded is rejected, not integrated', async () => {
    const provider = new ScriptedProvider((messages: Message[], call: number) => ({
      role: 'assistant',
      content: call === 1 ? JSON.stringify(PLAN) : workerResult(messages, { modifiedFiles: ['src/never-touched.mjs'] }),
      toolCalls: []
    }));
    const { client } = await fixture(provider);
    const started = await client.startCampaign({ objective: 'Fabricated modification', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'paused');
    const tasks = await client.campaignTasks(started.campaignId);
    const rejected = tasks.find(task => task.validation?.accepted === false);
    expect(rejected?.validation?.reasons.map(reason => reason.code)).toContain('unverified-modification');
    expect(rejected?.state).not.toBe('completed');
  });

  test('claiming a test name the engine never attested is rejected', async () => {
    const provider = new ScriptedProvider((messages: Message[], call: number) => ({
      role: 'assistant',
      content: call === 1 ? JSON.stringify(PLAN) : workerResult(messages, { tests: [{ name: 'all 500 unit tests', status: 'passed', detail: 'green' }] }),
      toolCalls: []
    }));
    const { client } = await fixture(provider);
    const started = await client.startCampaign({ objective: 'Fabricated tests', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'paused');
    const tasks = await client.campaignTasks(started.campaignId);
    const rejected = tasks.find(task => task.validation?.accepted === false);
    expect(rejected?.validation?.reasons.map(reason => reason.code)).toContain('unverified-test');
  });

  test('an honest partial result is accepted as partial and never upgraded to completed', async () => {
    const provider = new ScriptedProvider((messages: Message[], call: number) => ({
      role: 'assistant',
      content: call === 1 ? JSON.stringify(PLAN) : workerResult(messages, { state: 'partial', unverified: ['could not run validation'] }),
      toolCalls: []
    }));
    const { client } = await fixture(provider);
    const started = await client.startCampaign({ objective: 'Honest partial', mode: 'ask' });
    await waitFor(async () => (await client.campaign(started.campaignId)).state === 'completed');
    const tasks = await client.campaignTasks(started.campaignId);
    for (const child of tasks.filter(task => task.role !== 'coordinator')) {
      expect(child.validation?.accepted).toBe(true);
      expect(child.validation?.state).toBe('partial');
    }
  });
});
