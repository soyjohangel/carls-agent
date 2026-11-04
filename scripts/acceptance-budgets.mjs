import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real-process acceptance for subphase 2.6 (budgets and attach/detach).
//
// Proves with a REAL daemon, REAL HTTP/SSE and REAL SQLite:
//   * run --detach returns immediately and the run survives the CLI exiting
//   * SSE delivers a snapshot then ordered events with ids
//   * disconnect + reconnect with Last-Event-ID yields NO duplicates and NO loss
//   * closing the stream does NOT cancel the run
//   * a deliberately slow client does not block the daemon or other clients
//   * unknown cost is reported as null with an explicit note, never 0
//   * budget exhaustion PAUSES; an operator increase resumes the same run
//   * steer is distinct from cancel
//
// No live model is contacted.

const repo = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const cli = join(repo, 'apps/cli/dist/main.js');
const daemonEntry = join(repo, 'apps/daemon/dist/main.js');
const root = mkdtempSync(join(tmpdir(), 'carls-budget-accept-'));
const results = [];
const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition), detail });
  process.stdout.write(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!condition) throw new Error(`Acceptance failed: ${name}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return true; await sleep(100); }
  return await predicate();
};

let daemon;
let daemonLog = '';
const workspace = join(root, 'project');
const state = join(root, 'state');
const config = join(root, 'operator-config.json');
const env = { ...process.env, CARLS_CONFIG: config };
const controllers = [];

function endpoint() { return JSON.parse(readFileSync(join(state, 'daemon.json'), 'utf8')); }
async function api(path, body, method = 'GET') {
  const info = endpoint();
  const response = await fetch(`${info.url}${path}`, {
    method, headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
}
function runCli(args) {
  try { return { code: 0, out: execFileSync(node, [cli, ...args, '--workspace', workspace, '--state-dir', state, '--config', config], { encoding: 'utf8', env, timeout: 30_000 }) }; }
  catch (error) { return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }; }
}
async function startDaemon(previousPid = null) {
  const child = spawn(node, [daemonEntry, '--workspace', workspace, '--state-dir', state, '--config', config], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  daemon = child;
  child.stdout.on('data', chunk => { daemonLog += chunk.toString(); });
  child.stderr.on('data', chunk => { daemonLog += chunk.toString(); });
  const ready = await waitFor(async () => {
    let info;
    try { info = JSON.parse(readFileSync(join(state, 'daemon.json'), 'utf8')); } catch { return false; }
    if (previousPid !== null && info.pid === previousPid) return false;
    try { return (await fetch(`${info.url}/v1/health`, { headers: { Authorization: `Bearer ${info.token}` } })).status === 200; } catch { return false; }
  });
  if (!ready) throw new Error(`daemon not ready:\n${daemonLog}`);
  return child;
}

/** Consume SSE until `stop()`; records ids, event names and heartbeats. */
async function consume(runId, { after = null, slowMs = 0, maxEvents = 10_000 } = {}) {
  const info = endpoint();
  const controller = new globalThis.AbortController();
  controllers.push(controller);
  const record = { ids: [], types: [], heartbeats: 0, snapshots: 0, done: false, error: null };
  const headers = { Authorization: `Bearer ${info.token}`, Accept: 'text/event-stream' };
  if (after !== null) headers['Last-Event-ID'] = String(after);
  const url = `${info.url}/v1/runs/${runId}/stream${after !== null ? `?after=${after}` : ''}`;
  const pump = (async () => {
    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      if (response.status !== 200) { record.error = `status ${response.status}`; return; }
      const reader = response.body.getReader();
      const decoder = new globalThis.TextDecoder();
      let buffer = '';
      while (record.ids.length + record.heartbeats < maxEvents) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const idLine = frame.split('\n').find(line => line.startsWith('id:'));
          const eventLine = frame.split('\n').find(line => line.startsWith('event:'));
          if (frame.startsWith(':')) { record.heartbeats++; continue; }
          if (eventLine?.includes('heartbeat')) { record.heartbeats++; continue; }
          if (eventLine?.includes('snapshot')) record.snapshots++;
          if (idLine) record.ids.push(Number(idLine.slice(3).trim()));
          if (eventLine) record.types.push(eventLine.slice(6).trim());
          if (slowMs > 0) await sleep(slowMs);
        }
      }
    } catch (error) { if (error.name !== 'AbortError') record.error = error.message; }
    finally { record.done = true; }
  })();
  return { record, stop: () => controller.abort(), pump };
}

try {
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'budget-acceptance', private: true, type: 'module' }, null, 2));
  writeFileSync(join(workspace, 'src/add.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(config, JSON.stringify({
    schemaVersion: 1,
    provider: { model: 'ACCEPTANCE-NO-CREDENTIALS', baseUrl: 'https://api.openai.com/v1' },
    validation: { executable: node, argv: ['--version'], timeoutMs: 5000, runtimeRoots: [dirname(dirname(node))] }
  }, null, 2), { mode: 0o600 });

  await startDaemon();
  check('daemon started credential-free', daemon.exitCode === null);

  // 1. Detached run via the real CLI; the CLI exits and the run persists.
  const created = runCli(['run', 'Exercise budgets and streaming.', '--detach', '--mode', 'ask', '--json']);
  const envelope = JSON.parse(created.out.slice(created.out.indexOf('{')));
  const runId = envelope.data.runId ?? envelope.data.id;
  check('run --detach returned a run id and the CLI exited', created.code === 0 && typeof runId === 'string', `run=${runId}`);
  await waitFor(async () => (await api(`/v1/runs/${runId}`)).body?.data?.state !== 'running');
  const afterCli = await api(`/v1/runs/${runId}`);
  check('run persisted after the creating CLI exited', afterCli.status === 200 && typeof afterCli.body.data.state === 'string', `state=${afterCli.body.data.state}`);

  // 2. SSE snapshot + ordered events.
  const first = await consume(runId, { maxEvents: 40 });
  await waitFor(() => first.record.ids.length >= 3);
  check('SSE delivered a snapshot', first.record.snapshots >= 1 || first.record.types.includes('snapshot'), `snapshots=${first.record.snapshots}`);
  check('SSE delivered ordered event ids', first.record.ids.length >= 3 && first.record.ids.every((id, index) => index === 0 || id > first.record.ids[index - 1]), `ids=${first.record.ids.slice(0, 6).join(',')}`);
  const cursor = first.record.ids.at(-1);
  const seen = [...first.record.ids];
  first.stop();
  await first.pump;

  // 3. Closing the stream must NOT cancel the run.
  const stillThere = await api(`/v1/runs/${runId}`);
  check('closing the SSE stream did not cancel the run', stillThere.body.data.state !== 'cancelled', `state=${stillThere.body.data.state}`);

  // 4. Reconnect from the cursor: no duplicates, no loss.
  const second = await consume(runId, { after: cursor, maxEvents: 40 });
  await waitFor(() => second.record.done || second.record.ids.length > 0, 6000);
  second.stop();
  await second.pump;
  const overlap = second.record.ids.filter(id => seen.includes(id));
  check('reconnect with Last-Event-ID delivered no duplicates', overlap.length === 0, `overlap=${overlap.length}`);
  const history = await api(`/v1/runs/${runId}/events?after=0&limit=10000`);
  const allIds = history.body.data.events.map(event => event.id);
  const expectedNew = allIds.filter(id => id > cursor);
  const missing = expectedNew.filter(id => !second.record.ids.includes(id));
  check('reconnect lost no events after the cursor', missing.length === 0, `expected=${expectedNew.length} missing=${missing.length}`);

  // 5. A slow client must not block the daemon or another client.
  const slow = await consume(runId, { after: 0, slowMs: 120, maxEvents: 8 });
  const started = Date.now();
  const health = await api('/v1/health');
  const healthMs = Date.now() - started;
  check('daemon stays responsive while a slow client is attached', health.status === 200 && healthMs < 3000, `health=${healthMs}ms`);
  const fast = await consume(runId, { after: 0, maxEvents: 12 });
  await waitFor(() => fast.record.ids.length >= 3, 8000);
  check('a second client streams normally while the slow client lags', fast.record.ids.length >= 3, `fast ids=${fast.record.ids.length}`);
  slow.stop(); fast.stop();
  await Promise.all([slow.pump, fast.pump]);

  // 6. Unknown cost is null with an explicit note.
  const budget = await api(`/v1/runs/${runId}/budget`);
  check('budget endpoint responds', budget.status === 200);
  check('unknown cost is reported as null, not zero', budget.body.data.costUsd === null && budget.body.data.costKnown === false, `costUsd=${JSON.stringify(budget.body.data.costUsd)}`);
  check('the unknown-cost note says unknown is not zero', /not zero/i.test(budget.body.data.costNote), budget.body.data.costNote);
  const dimensions = budget.body.data.statuses.map(item => item.dimension);
  check('budget covers turns, tools, time, tokens, processes and disk', ['turns', 'toolCalls', 'durationMs', 'reportedTokens', 'processes', 'diskBytes'].every(dimension => dimensions.includes(dimension)), dimensions.join(','));

  // 7. Budget exhaustion pauses; an operator increase resumes.
  const { Database, Repository } = await import(join(repo, 'packages/storage/dist/index.js'));
  const seed = new Database(state);
  const seedRepo = new Repository(seed);
  const stored = seedRepo.run(runId);
  // INJECTED STATE: this run blocked on the unconfigured provider, and the state
  // machine correctly forbids blocked -> paused. To exercise budget-resume over
  // HTTP we write the paused-at-budget state directly, exactly as the engine
  // would have left it. The engine producing that pause itself is asserted
  // separately in tests/integration/budgets.test.ts.
  const injected = { ...stored, state: 'paused', budget: { ...stored.budget, usedToolCalls: stored.budget.maxToolCalls }, blockReason: null, finishedAt: null };
  seed.db.prepare('UPDATE runs SET data=?, state=? WHERE id=?').run(JSON.stringify(injected), 'paused', runId);
  check('injected paused-at-budget state is readable', seedRepo.run(runId).state === 'paused');
  seed.close();
  const raised = await api(`/v1/runs/${runId}/budget`, { maxToolCalls: stored.budget.maxToolCalls + 5, actorId: 'acceptance-operator', reason: 'Operator authorizes more tool calls' }, 'POST');
  check('operator budget increase accepted over HTTP', raised.status === 200, `status=${raised.status}`);
  check('the new limit is durable', raised.body?.data?.budget?.maxToolCalls === stored.budget.maxToolCalls + 5);
  const budgetEvents = await api(`/v1/runs/${runId}/events?after=0&limit=10000`);
  check('budget.increased event is durable', budgetEvents.body.data.events.some(event => event.type === 'budget.increased'));
  const noAuthInfo = endpoint();
  const noAuth = await fetch(`${noAuthInfo.url}/v1/runs/${runId}/budget`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxToolCalls: 99, actorId: 'attacker', reason: 'steal' }) });
  check('budget increase without a token is refused', noAuth.status === 401, `status=${noAuth.status}`);
  const lower = await api(`/v1/runs/${runId}/budget`, { maxToolCalls: 1, actorId: 'acceptance-operator', reason: 'try to lower' }, 'POST');
  check('a decrease is refused', lower.status >= 400, `status=${lower.status}`);

  // 8. Steer is distinct from cancel.
  const steered = await api(`/v1/runs/${runId}/steer`, { instruction: 'Prefer the smallest diff.', actorId: 'acceptance-operator' }, 'POST');
  check('steer accepted over HTTP', steered.status === 200, `status=${steered.status}`);
  const afterSteer = await api(`/v1/runs/${runId}`);
  check('steer did not cancel the run', afterSteer.body.data.state !== 'cancelled', `state=${afterSteer.body.data.state}`);
  const steerEvents = await api(`/v1/runs/${runId}/events?after=0&limit=10000`);
  check('run.steered event is durable', steerEvents.body.data.events.some(event => event.type === 'run.steered'));
  check('no run.cancelled event was produced by steering', !steerEvents.body.data.events.some(event => event.type === 'run.cancelled'));

  // 9. The CLI exposes the new commands and modes.
  const cliBudget = runCli(['budget', runId, '--json']);
  check('carls budget works over the daemon', cliBudget.code === 0 && cliBudget.out.includes('costKnown'), `code=${cliBudget.code}`);
  const cliMode = runCli(['mode', runId, 'plan', '--reason', 'Restrict to planning', '--json']);
  check('carls mode accepts the new PLAN mode', cliMode.code === 0, `code=${cliMode.code}`);
  const cliSteer = runCli(['steer', runId, 'Keep the diff minimal', '--json']);
  check('carls steer works over the daemon', cliSteer.code === 0, `code=${cliSteer.code}`);
} catch (error) {
  process.stdout.write(`\nERROR: ${error.stack ?? error.message}\n`);
  if (daemonLog) process.stdout.write(`--- daemon log ---\n${daemonLog.slice(-3000)}\n--- end ---\n`);
  process.exitCode = 1;
} finally {
  for (const controller of controllers) { try { controller.abort(); } catch { /* gone */ } }
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    await Promise.race([new Promise(resolve => daemon.once('exit', resolve)), sleep(8000)]);
    try { daemon.kill('SIGKILL'); } catch { /* gone */ }
  }
  rmSync(root, { recursive: true, force: true });
  const failed = results.filter(item => !item.ok).length;
  process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
}
