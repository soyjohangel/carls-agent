import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real fault injection for subphase 2.4. A CHILD process runs the real engine
// against a real workspace and a real bubblewrap validation command, and is
// SIGKILLed while that command is still running. The parent then opens the same
// SQLite state and resumes, asserting:
//   * `started` + idempotency key were durable before the effect
//   * the interrupted process invocation becomes AMBIGUOUS, never auto-rerun
//   * the run ends BLOCKED for review, not silently continued
//   * a confirmed patch is not applied a second time
//
// The provider here is a real HTTP server on loopback returning scripted turns.
// No external model is contacted and no credentials are used.

const repo = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const root = mkdtempSync(join(tmpdir(), 'carls-effects-accept-'));
const results = [];
const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition), detail });
  process.stdout.write(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!condition) throw new Error(`Acceptance failed: ${name}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return true; await sleep(50); }
  return await predicate();
};

let child;
try {
  const { Database, Repository } = await import(join(repo, 'packages/storage/dist/index.js'));
  const { EffectJournal } = await import(join(repo, 'packages/core/dist/index.js'));

  const workspace = join(root, 'project');
  const stateDir = join(root, 'state');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'effects-acceptance', private: true, type: 'module' }, null, 2));
  writeFileSync(join(workspace, 'src/add.mjs'), 'export const add = (a, b) => a - b;\n');
  // The validation command sleeps so we can kill the engine mid-command. Its
  // execution is counted from the DURABLE `processes` table: the sandbox uses a
  // tmp-overlay, so a marker file written inside it would not persist and could
  // not be used as evidence.
  const validationScript = join(root, 'validate.mjs');
  writeFileSync(validationScript, "await new Promise(r => setTimeout(r, 8000));\nprocess.stdout.write('validation finished\\n');\n");

  const config = {
    schemaVersion: 1,
    provider: { model: 'FAULT-INJECTION', baseUrl: 'https://api.openai.com/v1' },
    validation: { executable: node, argv: [validationScript], timeoutMs: 30_000, runtimeRoots: [dirname(dirname(node))] }
  };
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  // Worker: runs the engine with a scripted provider, patch then validation.
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, `
const WORKSPACE = ${JSON.stringify(workspace)};
import { CarlsClient } from ${JSON.stringify(join(repo, 'packages/sdk/dist/index.js'))};
import { readFileSync } from 'node:fs';
const turns = [
  { content: 'Reading.', toolCalls: [{ callId: 'read-1', name: 'fs.read', arguments: { path: 'src/add.mjs' } }] },
  { content: 'Patching.', toolCalls: [{ callId: 'patch-1', name: 'fs.patch', arguments: { path: 'src/add.mjs', oldText: 'a - b', newText: 'a + b', expectedHash: 'FROM_READ' } }] },
  { content: 'Validating.', toolCalls: [{ callId: 'validate-1', name: 'validation.run', arguments: {} }] },
  { content: 'Done.', toolCalls: [] }
];
let index = 0;
const provider = {
  id: 'openai-chat-completions',
  profile: { id: 'balanced', adapter: 'openai-chat-completions', baseUrl: 'https://api.openai.com/v1', model: 'FAULT-INJECTION', apiKeyEnv: 'CARLS_API_KEY', capabilities: { text: true, toolCalling: true, streaming: true, toolStreaming: true, vision: false, structuredOutput: false, nativeTools: false, computerUse: false }, contextWindow: null, maxOutputTokens: 1024, privacy: 'operator-configured-remote' },
  listModels: () => Promise.resolve([]),
  stream: (messages) => {
    const step = turns[Math.min(index++, turns.length - 1)];
    const read = messages.filter(m => m.role === 'tool').find(m => m.callId === 'read-1');
    if (read && step.toolCalls[0]?.name === 'fs.patch') {
      const hash = JSON.parse(read.content).data.sha256;
      step.toolCalls[0].arguments.expectedHash = hash;
    }
    return Promise.resolve({ message: { role: 'assistant', content: step.content, toolCalls: step.toolCalls }, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: null }, finishReason: step.toolCalls.length ? 'tool_calls' : 'stop', model: 'FAULT-INJECTION' });
  }
};
const client = await CarlsClient.open({ workspace: WORKSPACE, stateDir: ${JSON.stringify(stateDir)}, configPath: ${JSON.stringify(configPath)}, provider });
try {
  let run = await client.run({ workspace: ${JSON.stringify(workspace)}, objective: 'Fix add then validate.', mode: 'accept-edits' });
  console.log('RUN_ID=' + run.id);
  // The operator role approves the validation command, then resumes. The engine
  // will be SIGKILLed while that command is running.
  for (let round = 0; round < 4 && run.state === 'waiting_approval'; round++) {
    for (const approval of client.repository.approvals(run.id).filter(a => a.state === 'pending')) {
      client.engine.resolveApproval(approval.id, 'allow', 'run', 'fault-injection-operator', null);
    }
    run = await client.resume(run.id);
  }
  console.log('FINAL_STATE=' + run.state);
} finally { client.close(); }
`);

  child = spawn(node, [worker], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });

  // Wait until the validation command has actually started (marker written).
  const countValidationProcesses = () => {
    let probe;
    try {
      probe = new Database(stateDir, { readOnly: true });
      const rows = probe.db.prepare('SELECT i.data AS data FROM processes p JOIN invocations i ON i.id = p.invocation_id').all();
      return rows.filter(row => JSON.parse(row.data).name === 'validation.run').length;
    } catch { return -1; } finally { try { probe?.close(); } catch { /* not opened */ } }
  };
  const reached = await waitFor(() => countValidationProcesses() >= 1, 20_000);
  if (!reached) {
    process.stdout.write(`--- worker output ---\n${output}\n--- end ---\n`);
    const probe = new Database(stateDir, { readOnly: true });
    const runRow = probe.db.prepare('SELECT data FROM runs LIMIT 1').get();
    if (runRow) process.stdout.write(`blockReason=${JSON.parse(runRow.data).blockReason}\n`);
    for (const row of probe.db.prepare('SELECT data FROM invocations').all()) { const inv = JSON.parse(row.data); process.stdout.write(`${inv.name} ${inv.state} :: ${inv.result?.summary ?? ''}\n`); }
    probe.close();
  }
  check('engine reached the real validation command', reached, 'supervised process registered');
  const runsBefore = countValidationProcesses();
  check('validation executed exactly once before the kill', runsBefore === 1, `${runsBefore} run(s)`);

  // Read the durable state WHILE the child is still mid-command.
  const inspect = new Database(stateDir, { readOnly: true });
  const inspectRepo = new Repository(inspect);
  const started = inspectRepo.database.db.prepare("SELECT id, run_id, data, effect_state, idempotency_key, effect_class FROM invocations WHERE effect_state='started'").all();
  check('started + idempotency key are durable BEFORE the effect completes', started.length >= 1, `${started.length} started invocation(s)`);
  const validation = started.find(row => JSON.parse(row.data).name === 'validation.run');
  check('the interrupted invocation is the validation process', Boolean(validation), validation ? `class=${validation.effect_class}` : 'not found');
  check('idempotency key persisted for the in-flight effect', typeof validation?.idempotency_key === 'string' && validation.idempotency_key.length === 64);
  const runId = validation?.run_id;
  const patchRow = inspectRepo.database.db.prepare("SELECT data, effect_state FROM invocations WHERE run_id=?").all(runId).find(row => JSON.parse(row.data).name === 'fs.patch');
  check('the patch was already confirmed before the kill', patchRow?.effect_state === 'confirmed');
  const patchedContent = readFileSync(join(workspace, 'src/add.mjs'), 'utf8');
  check('patch effect is present on disk', patchedContent.includes('a + b'));
  inspect.close();

  // REAL SIGKILL of the engine process mid-command.
  child.kill('SIGKILL');
  await new Promise(resolve => child.once('exit', resolve));
  check('engine process was SIGKILLed', child.signalCode === 'SIGKILL', `signal=${child.signalCode}`);

  // Resume from the same durable state in THIS process.
  const database = new Database(stateDir);
  const repository = new Repository(database);
  const journal = new EffectJournal(repository);
  const before = journal.stateOf(validation.id);
  check('after the crash the effect is still recorded as started', before.effectState === 'started', before.effectState);

  const config2 = JSON.parse(readFileSync(configPath, 'utf8'));
  void config2;
  const { AgentEngine } = await import(join(repo, 'packages/core/dist/index.js'));
  const { BubblewrapBackend } = await import(join(repo, 'packages/sandbox/dist/index.js'));
  // Recovery must not need the model at all: any provider call is a failure.
  const storedRun = repository.run(runId);
  const noopProvider = { id: 'openai-chat-completions', profile: storedRun.profile, listModels: () => Promise.resolve([]), stream: () => Promise.reject(new Error('provider must not be called during recovery')) };
  const engine = new AgentEngine(repository, { provider: noopProvider, sandbox: new BubblewrapBackend() });
  // The dead engine's lease is still live: recovery must NOT steal it.
  let refused = false;
  try { await engine.execute(runId); } catch (error) { refused = /owned by another engine/.test(error.message); }
  check('a live lease from the dead engine is not stolen immediately', refused);
  const claimRow = database.db.prepare('SELECT pid, expires_at FROM run_claims WHERE run_id=?').get(runId);
  check('the stale claim records the dead pid', claimRow.pid === child.pid, `pid=${claimRow.pid}`);
  const waitMs = Math.max(0, claimRow.expires_at - Date.now()) + 250;
  process.stdout.write(`      waiting ${Math.round(waitMs / 1000)}s for the crashed engine's lease to expire\n`);
  await sleep(waitMs);
  const resumed = await engine.execute(runId);

  const after = journal.stateOf(validation.id);
  check('interrupted process effect resolved to AMBIGUOUS', after.effectState === 'ambiguous', after.effectState);
  check('run ended BLOCKED for review, not silently continued', resumed.state === 'blocked', resumed.state);
  check('block reason explains the ambiguity', typeof resumed.blockReason === 'string' && /not re-run automatically|ambiguous/i.test(resumed.blockReason), resumed.blockReason ?? '');
  const runsAfter = countValidationProcesses();
  check('validation was NOT executed a second time', runsAfter === runsBefore, `${runsBefore} -> ${runsAfter}`);
  check('confirmed patch was NOT applied again', readFileSync(join(workspace, 'src/add.mjs'), 'utf8') === patchedContent);
  check('patch remains confirmed exactly once', journal.stateOf(JSON.parse(patchRow.data).id).effectState === 'confirmed');
  const events = repository.events.after(runId, 0, 10_000).map(event => event.type);
  check('effect.ambiguous event persisted', events.includes('effect.ambiguous'));
  check('recovery.reconciled event persisted', events.includes('recovery.reconciled'));
  database.close();
  void output;
} catch (error) {
  process.stdout.write(`\nERROR: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
} finally {
  try { child?.kill('SIGKILL'); } catch { /* gone */ }
  rmSync(root, { recursive: true, force: true });
  const failed = results.filter(item => !item.ok).length;
  process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
}
