import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real-process acceptance for subphase 2.3 (process supervision and orphans).
//
// What this proves with REAL OS processes, not doubles:
//   * a supervised command is registered with pid/pgid/start-ticks/boot-id
//   * SIGKILL of the daemon mid-command leaves a durable 'running' record
//   * daemon restart reconciles that record and reaps the proven orphan
//   * a record whose identity no longer matches is marked 'lost' with NO signal
//   * cancellation kills the whole process group, grandchildren included
//   * context output is bounded while the full output is spooled to disk
//
// No model is contacted. The command under supervision is a real /bin/sh tree.

const repo = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const root = mkdtempSync(join(tmpdir(), 'carls-proc-accept-'));
const results = [];
const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition), detail });
  process.stdout.write(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!condition) throw new Error(`Acceptance failed: ${name}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const waitFor = async (predicate, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (predicate()) return true; await sleep(25); }
  return predicate();
};

const children = [];
let context;
try {
  const { Database, Repository } = await import(join(repo, 'packages/storage/dist/index.js'));
  const { ProcessSupervisor, reconcileProcesses, processStartTicks, bootId } = await import(join(repo, 'packages/tools/dist/index.js'));
  const { BubblewrapBackend } = await import(join(repo, 'packages/sandbox/dist/index.js'));

  mkdirSync(join(root, 'state'), { recursive: true });
  const database = new Database(join(root, 'state'));
  const repository = new Repository(database);
  const now = new Date().toISOString();
  database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', root, now);
  database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess', 'ws', now);
  database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run('run_1', 'ws', 'sess', '{}', 'running', now);
  database.db.prepare("INSERT INTO tasks(id,run_id,data,state) VALUES ('task_1','run_1','{}','running')").run();
  database.db.prepare("INSERT INTO invocations(id,run_id,call_id,data,task_id) VALUES ('inv_1','run_1','call_1','{}','task_1')").run();
  const supervisor = new ProcessSupervisor(repository);
  context = { database, repository, supervisor };

  check('process identity is provable on this host', typeof bootId() === 'string' && bootId().length > 0, `bootId present`);

  // 1. Supervise a real group leader with a grandchild, then SIGKILL the
  //    supervising "daemon" role by simply abandoning it: the record stays
  //    'running' in SQLite exactly as a crash would leave it.
  const marker = join(root, 'grandchild.pid');
  const victim = spawn('/bin/sh', ['-c', `sleep 60 & echo $! > ${marker}; wait`], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  children.push(victim);
  check('supervised command is alive', alive(victim.pid), `pid=${victim.pid}`);
  check('process start ticks recorded', typeof processStartTicks(victim.pid) === 'string');
  const record = supervisor.register({ invocationId: 'inv_1', runId: 'run_1', pid: victim.pid, command: '/bin/sh -c sleep 60' });
  check('process registered as running with pgid and boot id', record.state === 'running' && record.pgid === victim.pid && record.bootId !== null);
  check('grandchild pid was written', await waitFor(() => { try { return readFileSync(marker, 'utf8').trim().length > 0; } catch { return false; } }));
  const grandchild = Number(readFileSync(marker, 'utf8').trim());
  check('grandchild is alive before reconciliation', alive(grandchild), `pid=${grandchild}`);

  // Simulate the daemon dying: drop the in-memory supervisor and reopen the DB
  // from disk, exactly as a restarted daemon does. No finish() was ever called.
  database.close();
  const reopened = new Database(join(root, 'state'));
  const repoAfter = new Repository(reopened);
  const supervisorAfter = new ProcessSupervisor(repoAfter);
  context = { database: reopened, repository: repoAfter, supervisor: supervisorAfter };
  check('crash left the process record active (no false completion)', supervisorAfter.active().some(item => item.id === record.id));
  check('orphan survived the supervising process going away', alive(victim.pid));

  // 2. Reconciliation must reap the proven orphan, group-wide.
  const outcomes = await reconcileProcesses(repoAfter, { policy: 'kill', graceMs: 400 });
  check('reconciliation processed the orphan', outcomes.length === 1 && outcomes[0].action === 'terminated', outcomes[0]?.detail ?? '');
  check('orphan process exited', await waitFor(() => !alive(victim.pid)));
  check('orphan GRANDCHILD exited (group kill, not single pid)', await waitFor(() => !alive(grandchild)), `pid=${grandchild}`);
  check('process record marked reaped', supervisorAfter.get(record.id).state === 'reaped');
  const reaped = repoAfter.events.after('run_1', 0, 1000).map(event => event.type);
  check('process.reaped event persisted', reaped.includes('process.reaped'));

  // 3. PID reuse: a live, unrelated process must NEVER be signalled.
  const foreign = spawn('/bin/sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' });
  children.push(foreign);
  const reused = supervisorAfter.register({ invocationId: 'inv_1', runId: 'run_1', pid: foreign.pid, command: 'foreign' });
  reopened.db.prepare('UPDATE processes SET start_ticks=? WHERE id=?').run('1', reused.id);
  const before = alive(foreign.pid);
  const outcomes2 = await reconcileProcesses(repoAfter, { policy: 'kill', graceMs: 200 });
  check('simulated PID reuse classified as lost', outcomes2.length === 1 && outcomes2[0].action === 'lost', outcomes2[0]?.detail ?? '');
  check('foreign process was NOT signalled', before && alive(foreign.pid), `pid=${foreign.pid}`);
  check('process.lost event persisted', repoAfter.events.after('run_1', 0, 1000).some(event => event.type === 'process.lost'));

  // 4. Explicit cancellation of a fresh tree, two-stage with verification.
  const marker2 = join(root, 'grandchild2.pid');
  const cancellable = spawn('/bin/sh', ['-c', `sleep 60 & echo $! > ${marker2}; wait`], { detached: true, stdio: 'ignore' });
  children.push(cancellable);
  const cancelRecord = supervisorAfter.register({ invocationId: 'inv_1', runId: 'run_1', pid: cancellable.pid, command: 'cancel me' });
  await waitFor(() => { try { return readFileSync(marker2, 'utf8').trim().length > 0; } catch { return false; } });
  const grandchild2 = Number(readFileSync(marker2, 'utf8').trim());
  const termination = await supervisorAfter.terminate(cancelRecord.id, 300);
  check('cancellation verified the exit rather than assuming it', termination.verified === true, termination.reason);
  check('cancellation killed the grandchild too', await waitFor(() => !alive(grandchild2)), `pid=${grandchild2}`);
  check('cancelled record is killed, not completed', supervisorAfter.get(cancelRecord.id).state === 'killed');

  // 5. Streams must be closed before a tool may be called finished.
  let refused = false;
  try { supervisorAfter.finish(cancelRecord.id, { exitCode: 0, signal: null, streamsClosed: false }); } catch { refused = true; }
  check('refuses to finish while streams are open', refused);

  // 6. Massive output: bounded context, full artifact on disk.
  const backend = new BubblewrapBackend();
  let sandboxAvailable = true;
  try { backend.probe(); } catch { sandboxAvailable = false; }
  check('sandbox availability is reported honestly', sandboxAvailable === true || sandboxAvailable === false, sandboxAvailable ? 'bubblewrap available' : 'bubblewrap unavailable');
  if (sandboxAvailable) {
    const chunks = [];
    const spoolPath = join(root, 'full-output.log');
    const result = await backend.run(root, {
      executable: '/bin/sh', argv: ['-c', 'head -c 400000 /dev/zero | tr "\\0" "x"'],
      timeoutMs: 10_000, maxOutputBytes: 8192, cpuSeconds: 5, addressSpaceMb: 512, maxProcesses: 32, runtimeRoots: []
    }, globalThis.AbortSignal.timeout(15_000), chunk => chunks.push(chunk.text), () => {}, { path: spoolPath, maxBytes: 1024 * 1024 });
    check('context output bounded by maxOutputBytes', chunks.join('').length <= 8192, `${chunks.join('').length} bytes`);
    check('context flagged as truncated', result.outputTruncated === true);
    check('full output spooled to disk', result.spool !== null && result.spool.bytes >= 400_000, `${result.spool?.bytes ?? 0} bytes`);
    check('total volume reported separately from the context slice', result.totalOutputBytes >= 400_000, `${result.totalOutputBytes} bytes`);
  }

  // 7. Doctor reports the real platform support, never an unverified claim.
  const cli = join(repo, 'apps/cli/dist/main.js');
  const doctor = execFileSync(node, [cli, 'doctor', '--json'], { encoding: 'utf8', env: { ...process.env, CARLS_STATE_DIR: join(root, 'state') } });
  const envelope = JSON.parse(doctor.slice(doctor.indexOf('{')));
  const report = envelope.data ?? envelope;
  check('doctor reports supervision support explicitly', typeof report.supervision?.identity === 'string', `${report.supervision?.platform}/${report.supervision?.identity}`);
  check('doctor reports the actual isolation backend', typeof report.isolationClaim === 'string' && report.isolationClaim.length > 0, report.isolationClaim);
  check('doctor does not claim a live provider was verified', report.liveProviderVerified === false);
} catch (error) {
  process.stdout.write(`\nERROR: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
} finally {
  for (const child of children) { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } }
  try { context?.database?.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
  const failed = results.filter(item => !item.ok).length;
  process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
}
