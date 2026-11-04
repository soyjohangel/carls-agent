import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real-process acceptance for subphase 2.1. No test double is injected into the
// daemon here: it runs with the operator config and no credentials, so the model
// call fails and the run blocks. That is exactly what we assert — the daemon
// survives the CLI exiting, keeps owning the run, and serves history over HTTP.
// A live model is NOT exercised by this script.

const repo = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const cli = join(repo, 'apps/cli/dist/main.js');
const daemonEntry = join(repo, 'apps/daemon/dist/main.js');
const root = mkdtempSync(join(tmpdir(), 'carls-daemon-accept-'));
const workspace = join(root, 'project');
const state = join(root, 'state');
const config = join(root, 'operator-config.json');
const results = [];
const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition), detail });
  process.stdout.write(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!condition) throw new Error(`Acceptance failed: ${name}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let daemon;
try {
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'daemon-acceptance', private: true, type: 'module' }, null, 2));
  writeFileSync(join(workspace, 'src/add.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(config, JSON.stringify({
    schemaVersion: 1,
    provider: { model: 'ACCEPTANCE-NO-CREDENTIALS', baseUrl: 'https://api.openai.com/v1' },
    validation: { executable: node, argv: ['--version'], timeoutMs: 5000, runtimeRoots: [dirname(dirname(node))] }
  }, null, 2), { mode: 0o600 });

  // 1. Start the daemon as a separate OS process.
  daemon = spawn(node, [daemonEntry, '--workspace', workspace, '--state-dir', state, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
  let daemonLog = '';
  daemon.stdout.on('data', chunk => { daemonLog += chunk.toString(); });
  daemon.stderr.on('data', chunk => { daemonLog += chunk.toString(); });
  daemon.on('exit', () => { if (daemonLog.length > 0) process.stdout.write(`[daemon log]\n${daemonLog}`); });
  const endpointFile = join(state, 'daemon.json');
  for (let attempt = 0; attempt < 200 && !existsSync(endpointFile); attempt++) await sleep(50);
  check('daemon writes a discovery endpoint', existsSync(endpointFile));
  const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'));
  check('endpoint is loopback only', endpoint.url.startsWith('http://127.0.0.1:'), endpoint.url);
  check('endpoint file is mode 0600', (Number.parseInt((execFileSync('stat', ['-c', '%a', endpointFile], { encoding: 'utf8' })).trim(), 8) & 0o077) === 0);

  const api = async (path, init) => {
    const response = await fetch(`${endpoint.url}${path}`, { ...init, headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
    return { status: response.status, body: await response.json() };
  };

  // 2. A second daemon on the same state dir must fail cleanly.
  const second = await new Promise(resolve => {
    const child = spawn(node, [daemonEntry, '--workspace', workspace, '--state-dir', state, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stderr.on('data', chunk => { log += chunk.toString(); });
    child.on('exit', code => resolve({ code, log }));
  });
  check('second daemon exits non-zero', second.code !== 0, `exit=${second.code}`);
  check('second daemon reports a lock conflict', /lock conflict/i.test(second.log), second.log.trim().split('\n')[0]);

  // 3. Create a run through the CLI, which then exits.
  const runOutput = execFileSync(node, [cli, 'run', 'Inspect src/add.mjs and report what it does.', '--workspace', workspace, '--state-dir', state, '--config', config, '--detach', '--json'], { encoding: 'utf8' });
  const created = JSON.parse(runOutput).data;
  check('CLI returns a run id and detaches', typeof created.runId === 'string' && created.detached === true, created.runId);

  // 4. The CLI process is gone; the daemon keeps owning the run.
  await sleep(1500);
  const status = await api(`/v1/runs/${created.runId}`);
  check('run still exists after the creating CLI exited', status.status === 200);
  check('daemon reached a durable state without a live model', ['blocked', 'completed', 'running', 'waiting_approval', 'failed'].includes(status.body.data.state), status.body.data.state);
  check('no live provider verification is claimed', (await api('/v1/health')).body.data.liveProviderVerified === false);

  // 5. Attach via the CLI and replay history; cursor must be monotonic.
  const attached = execFileSync(node, [cli, 'events', created.runId, '--workspace', workspace, '--state-dir', state, '--config', config, '--json', '--after', '0'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const events = attached.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(value => value.type !== undefined);
  check('attach replays durable history', events.length > 0, `${events.length} events`);
  const sequences = events.map(event => event.sequence);
  check('history has no duplicates', new Set(sequences).size === sequences.length);
  check('history is ordered', JSON.stringify(sequences) === JSON.stringify([...sequences].sort((a, b) => a - b)));

  // 6. Reconnect from the last cursor: nothing already seen may be redelivered.
  const last = sequences.at(-1);
  const page = await api(`/v1/runs/${created.runId}/events?after=${last}&limit=100`);
  check('cursor resume delivers no old events', page.body.data.events.every(event => event.sequence > last));

  // 7. Unauthenticated access is refused.
  const anonymous = await fetch(`${endpoint.url}/v1/health`);
  check('request without token is rejected', anonymous.status === 401);

  // 8. SIGKILL the daemon; the lock must be recoverable on the next start.
  daemon.kill('SIGKILL');
  await new Promise(resolve => daemon.once('exit', resolve));
  daemon = undefined;
  check('stale lock file remains after SIGKILL', existsSync(join(state, 'daemon.lock')));
  const restarted = spawn(node, [daemonEntry, '--workspace', workspace, '--state-dir', state, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
  const restartLog = [];
  restarted.stderr.on('data', chunk => { restartLog.push(chunk.toString()); });
  restarted.stdout.on('data', chunk => { restartLog.push(chunk.toString()); });
  for (let attempt = 0; attempt < 200; attempt++) {
    await sleep(50);
    try { if (JSON.parse(readFileSync(endpointFile, 'utf8')).pid === restarted.pid) break; } catch { /* not yet */ }
  }
  const newEndpoint = JSON.parse(readFileSync(endpointFile, 'utf8'));
  check('daemon recovers a stale lock after SIGKILL', newEndpoint.pid === restarted.pid, `pid=${newEndpoint.pid}`);
  check('restarted daemon reports no error', !restartLog.join('').includes('daemon error'), restartLog.join('').trim().slice(0, 200));
  const afterRestart = await fetch(`${newEndpoint.url}/v1/runs/${created.runId}`, { headers: { Authorization: `Bearer ${newEndpoint.token}` } });
  check('run history survives daemon restart', afterRestart.status === 200);
  daemon = restarted;

  // 9. Ordered shutdown on SIGTERM releases the lock and endpoint.
  daemon.kill('SIGTERM');
  const exitCode = await new Promise(resolve => daemon.once('exit', resolve));
  daemon = undefined;
  check('SIGTERM shuts down cleanly', exitCode === 0, `exit=${exitCode}`);
  check('lock released on shutdown', !existsSync(join(state, 'daemon.lock')));
  check('endpoint removed on shutdown', !existsSync(endpointFile));

  process.stdout.write(`\nRESULT: PASS (${results.length} checks)\n`);
  process.stdout.write('NOTE: no live model was contacted; the provider had no credentials by design.\n');
} finally {
  if (daemon) { daemon.kill('SIGKILL'); await new Promise(resolve => daemon.once('exit', resolve)); }
  rmSync(root, { recursive: true, force: true });
}
