import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireGateLock, checkHostIdle, classifySoak, distribution, hostMetrics } from './lib/gate-lock.mjs';

// Bounded soak. This measures REPEATED run churn against one long-lived daemon:
// many create/attach/resolve cycles, watching for leaks (RSS, fds, event rows,
// WAL growth) and for any failure to stay responsive.
//
// It does NOT prove multi-day endurance. The duration and sample count are
// printed and must be quoted verbatim in any claim.
//
// The run is only trustworthy on a quiet host. This harness therefore:
//   1. refuses to start unless the host is idle (load and available memory);
//   2. holds the exclusive host lock, so heavy gates cannot overlap it;
//   3. detects stalls and classifies the measurement VALID or INVALID;
//   4. persists that verdict to --result so it cannot be quietly reinterpreted.
//
// Usage: node scripts/soak.mjs [--minutes 10] [--result FILE]
//                             [--min-available-mib N] [--max-load-per-cpu N]

const repo = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const daemonEntry = join(repo, 'apps/daemon/dist/main.js');
const args = process.argv.slice(2);
const minutesIndex = args.indexOf('--minutes');
const minutes = minutesIndex >= 0 ? Number(args[minutesIndex + 1]) : 10;
if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 180) throw new Error('--minutes must be in (0, 180]');

function option(name, fallback) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; }
const resultPath = option('--result', join(tmpdir(), 'carls-soak-result.json'));
// VALIDITY CRITERIA — fixed before the run, see docs/evidence/soak-validity-criteria.md.
// Changing these after seeing results would invalidate the measurement.
const maxSingleStallS = Number(option('--max-single-stall-s', '120'));
const idleLimits = {
  minAvailableMiB: Number(option('--min-available-mib', '700')),
  maxLoadPerCpu: Number(option('--max-load-per-cpu', '0.5'))
};

const precondition = checkHostIdle(idleLimits);
if (!precondition.idle) {
  const refusal = {
    validity: 'INVALID', measurementValidity: 'INVALID', outcome: 'NOT_RUN',
    invalidReasons: precondition.reasons, precondition, startedAt: new Date().toISOString(), durationS: 0
  };
  writeFileSync(resultPath, JSON.stringify(refusal, null, 2));
  process.stderr.write(`SOAK REFUSED: host is not idle.\n  - ${precondition.reasons.join('\n  - ')}\nVerdict written to ${resultPath}\n`);
  process.exit(2);
}
const releaseGateLock = acquireGateLock(`soak:${String(minutes)}min`);
process.stdout.write(`host precondition OK: ${JSON.stringify(precondition.metrics)}\n`);

const root = mkdtempSync(join(tmpdir(), 'carls-soak-'));
const workspace = join(root, 'project');
const state = join(root, 'state');
const config = join(root, 'operator-config.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let daemon;
let daemonLog = '';
const samples = [];
let failures = 0;
let iterations = 0;
// Event latency: wall time from the create request being accepted to the first
// SSE frame arriving on that run's stream. This is an end-to-end responsiveness
// measure, not a synthetic throughput number.
const eventLatenciesMs = [];

function endpoint() { return JSON.parse(readFileSync(join(state, 'daemon.json'), 'utf8')); }
async function api(path, body, method = 'GET') {
  const info = endpoint();
  const response = await fetch(`${info.url}${path}`, {
    method, headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
}
function fdCount(pid) { try { return readdirSync(`/proc/${pid}/fd`).length; } catch { return -1; } }
function rssKb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const line = status.split('\n').find(item => item.startsWith('VmRSS:'));
    return line ? Number(line.split(/\s+/)[1]) : -1;
  } catch { return -1; }
}
function stateBytes() {
  let total = 0;
  const walk = dir => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const full = join(dir, entry.name); if (entry.isDirectory()) walk(full); else total += statSync(full).size; } };
  try { walk(state); } catch { /* not created yet */ }
  return total;
}

const started = Date.now();
try {
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'soak', private: true, type: 'module' }, null, 2));
  writeFileSync(join(workspace, 'src/add.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(config, JSON.stringify({
    schemaVersion: 1,
    provider: { model: 'SOAK-NO-CREDENTIALS', baseUrl: 'https://api.openai.com/v1' },
    validation: { executable: node, argv: ['--version'], timeoutMs: 5000, runtimeRoots: [dirname(dirname(node))] }
  }, null, 2), { mode: 0o600 });

  daemon = spawn(node, [daemonEntry, '--workspace', workspace, '--state-dir', state, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
  daemon.stdout.on('data', chunk => { daemonLog += chunk.toString(); });
  daemon.stderr.on('data', chunk => { daemonLog += chunk.toString(); });
  const deadline = started + minutes * 60_000;
  const readyDeadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < readyDeadline && !ready) {
    try { ready = (await api('/v1/health')).status === 200; } catch { await sleep(100); }
  }
  if (!ready) throw new Error(`daemon not ready:\n${daemonLog}`);
  process.stdout.write(`soak started: duration_target=${minutes}min daemon_pid=${daemon.pid}\n`);

  while (Date.now() < deadline) {
    iterations++;
    try {
      const createStartedAt = Date.now();
      const created = await api('/v1/runs', { objective: `Soak iteration ${iterations}.`, mode: 'ask', detach: true }, 'POST');
      if (created.status !== 201) throw new Error(`create status ${created.status}`);
      const runId = created.body.data.id;
      // Attach briefly, then disconnect: the run must survive.
      const info = endpoint();
      const controller = new globalThis.AbortController();
      const stream = await fetch(`${info.url}/v1/runs/${runId}/stream`, { headers: { Authorization: `Bearer ${info.token}`, Accept: 'text/event-stream' }, signal: controller.signal });
      const reader = stream.body.getReader();
      const firstFrame = await reader.read();
      if (firstFrame && firstFrame.done !== true) eventLatenciesMs.push(Date.now() - createStartedAt);
      controller.abort();
      const status = await api(`/v1/runs/${runId}`);
      if (status.status !== 200) throw new Error(`status ${status.status}`);
      const health = await api('/v1/health');
      if (health.status !== 200) throw new Error('health failed');
    } catch (error) {
      failures++;
      process.stdout.write(`iteration ${iterations} FAILED: ${error.message}\n`);
    }
    if (iterations % 10 === 0 || Date.now() >= deadline) {
      const sample = {
        iteration: iterations, elapsedS: Math.round((Date.now() - started) / 1000),
        at: new Date().toISOString(),
        rssKb: rssKb(daemon.pid), fds: fdCount(daemon.pid), stateBytes: stateBytes(), failures,
        eventLatencyP50Ms: distribution(eventLatenciesMs).p50
      };
      samples.push(sample);
      process.stdout.write(`sample ${JSON.stringify(sample)}\n`);
    }
    await sleep(250);
  }

  const durationS = Math.round((Date.now() - started) / 1000);
  const first = samples[0];
  const last = samples.at(-1);
  const rssGrowthKb = first && last ? last.rssKb - first.rssKb : null;
  const fdGrowth = first && last ? last.fds - first.fds : null;
  const runs = (await api('/v1/runs')).body.data.runs.length;
  process.stdout.write('\n=== SOAK SUMMARY ===\n');
  process.stdout.write(`duration_s      : ${durationS}\n`);
  process.stdout.write(`iterations      : ${iterations}\n`);
  process.stdout.write(`failures        : ${failures}\n`);
  process.stdout.write(`runs_created    : ${runs}\n`);
  process.stdout.write(`samples         : ${samples.length}\n`);
  process.stdout.write(`rss_first_kb    : ${first?.rssKb}\n`);
  process.stdout.write(`rss_last_kb     : ${last?.rssKb}\n`);
  process.stdout.write(`rss_growth_kb   : ${rssGrowthKb}\n`);
  process.stdout.write(`fd_first        : ${first?.fds}\n`);
  process.stdout.write(`fd_last         : ${last?.fds}\n`);
  process.stdout.write(`fd_growth       : ${fdGrowth}\n`);
  process.stdout.write(`state_bytes     : ${last?.stateBytes}\n`);
  process.stdout.write(`daemon_alive    : ${daemon.exitCode === null}\n`);
  const rssDistribution = distribution(samples.map(sample => sample.rssKb));
  const fdDistribution = distribution(samples.map(sample => sample.fds));
  const latencyDistribution = distribution(eventLatenciesMs);
  const verdict = classifySoak({ durationS, samples, failures, precondition, maxSingleStallS });
  process.stdout.write(`rss_kb_p50_p95_p99_max : ${rssDistribution.p50} / ${rssDistribution.p95} / ${rssDistribution.p99} / ${rssDistribution.max} (n=${rssDistribution.n})\n`);
  process.stdout.write(`fds_p50_p95_p99_max    : ${fdDistribution.p50} / ${fdDistribution.p95} / ${fdDistribution.p99} / ${fdDistribution.max} (n=${fdDistribution.n})\n`);
  process.stdout.write(`event_ms_p50_p95_p99_max: ${latencyDistribution.p50} / ${latencyDistribution.p95} / ${latencyDistribution.p99} / ${latencyDistribution.max} (n=${latencyDistribution.n})\n`);
  process.stdout.write(`interval_s_p50_p95_p99_max: ${verdict.stall.intervalDistributionS.p50} / ${verdict.stall.intervalDistributionS.p95} / ${verdict.stall.intervalDistributionS.p99} / ${verdict.stall.intervalDistributionS.max} (n=${verdict.stall.intervalDistributionS.n})\n`);
  process.stdout.write(`largest_single_stall_s : ${verdict.stall.largestSingleStallS} (limit ${maxSingleStallS})\n`);
  for (const window of verdict.stall.windows) {
    process.stdout.write(`STALL ${window.durationS}s from t+${window.fromS}s to t+${window.toS}s\n`);
  }
  const record = {
    ...verdict,
    startedAt: new Date(started).toISOString(),
    durationS, iterations, failures, runsCreated: runs, samples: samples.length,
    rssFirstKb: first?.rssKb ?? null, rssLastKb: last?.rssKb ?? null, rssGrowthKb,
    fdFirst: first?.fds ?? null, fdLast: last?.fds ?? null, fdGrowth,
    stateBytes: last?.stateBytes ?? null,
    distributions: { rssKb: rssDistribution, fds: fdDistribution, eventLatencyMs: latencyDistribution, sampleIntervalS: verdict.stall.intervalDistributionS },
    rawSamples: samples,
    daemonAlive: daemon.exitCode === null,
    precondition, hostAtEnd: hostMetrics(),
    note: 'A bounded soak does NOT demonstrate multi-day endurance. Throughput from an INVALID run must not be quoted.'
  };
  if (daemon.exitCode !== null) { record.validity = 'INVALID'; record.invalidReasons.push('daemon exited during the soak'); }
  writeFileSync(resultPath, JSON.stringify(record, null, 2));
  process.stdout.write(`measurement     : ${record.measurementValidity}\n`);
  process.stdout.write(`outcome         : ${record.outcome}\n`);
  process.stdout.write(`VALIDITY        : ${record.validity}\n`);
  process.stdout.write(`stalled_seconds : ${verdict.stall.stalledSeconds} (${(verdict.stall.stallFraction * 100).toFixed(1)}% in ${verdict.stall.count} gaps)\n`);
  for (const reason of record.invalidReasons) process.stdout.write(`  invalid because: ${reason}\n`);
  process.stdout.write(`result_file     : ${resultPath}\n`);
  process.stdout.write('NOTE: a bounded soak does NOT demonstrate multi-day endurance.\n');
  if (record.validity !== 'VALID') process.exitCode = 1;
} catch (error) {
  process.stdout.write(`\nSOAK ERROR: ${error.stack ?? error.message}\n`);
  if (daemonLog) process.stdout.write(`--- daemon log ---\n${daemonLog.slice(-2000)}\n--- end ---\n`);
  process.exitCode = 1;
} finally {
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    await Promise.race([new Promise(resolve => daemon.once('exit', resolve)), sleep(10_000)]);
    try { daemon.kill('SIGKILL'); } catch { /* gone */ }
  }
  rmSync(root, { recursive: true, force: true });
  releaseGateLock();
}
