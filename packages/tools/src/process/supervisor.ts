import { randomUUID } from 'node:crypto';
import type { Repository } from '@carls/storage';
import { bootId, processAlive, processStartTicks, sameProcess } from './identity.js';

// Process supervision. A tool process is registered BEFORE it can produce
// effects, and is only considered finished when it has exited AND its streams
// have closed. Signals are sent to the process GROUP, and only after proving the
// recorded identity still matches: a PID alone can be reused.

export type ProcessState = 'starting' | 'running' | 'exited' | 'killed' | 'lost' | 'orphaned' | 'reaped';

export interface ProcessRecord {
  id: string; invocationId: string; runId: string; pid: number; pgid: number | null;
  startTicks: string | null; bootId: string | null; command: string; state: ProcessState;
  exitCode: number | null; signal: string | null; startedAt: string; finishedAt: string | null; ports: number[];
}

interface Row { id: string; invocation_id: string; run_id: string; pid: number; pgid: number | null; start_ticks: string | null; boot_id: string | null; command: string; state: ProcessState; exit_code: number | null; signal: string | null; started_at: string; finished_at: string | null; ports: string }
const toRecord = (row: Row): ProcessRecord => ({ id: row.id, invocationId: row.invocation_id, runId: row.run_id, pid: row.pid, pgid: row.pgid, startTicks: row.start_ticks, bootId: row.boot_id, command: row.command, state: row.state, exitCode: row.exit_code, signal: row.signal, startedAt: row.started_at, finishedAt: row.finished_at, ports: JSON.parse(row.ports) as number[] });

export interface TerminationResult { signalled: boolean; verified: boolean; escalated: boolean; reason: string }

export class ProcessSupervisor {
  constructor(private readonly repository: Repository, private readonly now: () => number = () => Date.now()) {}

  register(options: { invocationId: string; runId: string; pid: number; command: string; pgid?: number | null }): ProcessRecord {
    const record: ProcessRecord = {
      id: randomUUID(), invocationId: options.invocationId, runId: options.runId,
      pid: options.pid, pgid: options.pgid ?? options.pid,
      startTicks: processStartTicks(options.pid), bootId: bootId(),
      command: options.command.slice(0, 4000), state: 'running',
      exitCode: null, signal: null, startedAt: new Date(this.now()).toISOString(), finishedAt: null, ports: []
    };
    this.repository.database.db.prepare(
      'INSERT INTO processes(id,invocation_id,run_id,pid,pgid,start_ticks,boot_id,command,state,started_at,ports) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).run(record.id, record.invocationId, record.runId, record.pid, record.pgid, record.startTicks, record.bootId, record.command, record.state, record.startedAt, '[]');
    return record;
  }

  get(id: string): ProcessRecord {
    const row = this.repository.database.db.prepare('SELECT * FROM processes WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new Error(`processes record not found: ${id}`);
    return toRecord(row);
  }

  active(): ProcessRecord[] {
    return (this.repository.database.db.prepare("SELECT * FROM processes WHERE state IN ('starting','running') ORDER BY started_at").all() as unknown as Row[]).map(toRecord);
  }

  forInvocation(invocationId: string): ProcessRecord[] {
    return (this.repository.database.db.prepare('SELECT * FROM processes WHERE invocation_id=? ORDER BY started_at').all(invocationId) as unknown as Row[]).map(toRecord);
  }

  recordPort(id: string, port: number): void {
    const record = this.get(id);
    if (!record.ports.includes(port)) this.repository.database.db.prepare('UPDATE processes SET ports=? WHERE id=?').run(JSON.stringify([...record.ports, port]), id);
  }

  /** Mark finished only after the caller confirms exit AND stream closure. */
  finish(id: string, outcome: { exitCode: number | null; signal: string | null; streamsClosed: boolean; killed?: boolean }): ProcessRecord {
    if (!outcome.streamsClosed) throw new Error('Refusing to mark a process finished while its streams are still open');
    const state: ProcessState = outcome.killed === true ? 'killed' : 'exited';
    this.repository.database.db.prepare('UPDATE processes SET state=?, exit_code=?, signal=?, finished_at=? WHERE id=?')
      .run(state, outcome.exitCode, outcome.signal, new Date(this.now()).toISOString(), id);
    return this.get(id);
  }

  /**
   * Two-stage group termination with identity verification.
   * Returns whether the process was provably gone afterwards; a sent signal is
   * never treated as proof of death.
   */
  async terminate(id: string, graceMs = 500, pollMs = 25): Promise<TerminationResult> {
    const record = this.get(id);
    if (!this.identityMatches(record)) {
      this.repository.database.db.prepare('UPDATE processes SET state=?, finished_at=? WHERE id=?').run('lost', new Date(this.now()).toISOString(), id);
      return { signalled: false, verified: true, escalated: false, reason: 'Recorded process identity no longer matches; no signal sent' };
    }
    const group = record.pgid ?? record.pid;
    let signalled = false;
    try { process.kill(-group, 'SIGTERM'); signalled = true; }
    catch { /* group already gone */ }
    const deadline = this.now() + graceMs;
    while (this.now() < deadline) {
      if (!processAlive(record.pid)) { this.finish(id, { exitCode: null, signal: 'SIGTERM', streamsClosed: true, killed: true }); return { signalled, verified: true, escalated: false, reason: 'Exited after SIGTERM' }; }
      await sleep(pollMs);
    }
    let escalated = false;
    // Re-verify before escalating: the PID may have been reused during the grace window.
    if (this.identityMatches(record)) { try { process.kill(-group, 'SIGKILL'); escalated = true; } catch { /* already gone */ } }
    const killDeadline = this.now() + graceMs;
    while (this.now() < killDeadline) {
      if (!processAlive(record.pid)) { this.finish(id, { exitCode: null, signal: 'SIGKILL', streamsClosed: true, killed: true }); return { signalled, verified: true, escalated, reason: 'Exited after SIGKILL' }; }
      await sleep(pollMs);
    }
    this.repository.database.db.prepare('UPDATE processes SET state=? WHERE id=?').run('orphaned', id);
    return { signalled, verified: false, escalated, reason: 'Process still alive after SIGKILL; marked orphaned for review' };
  }

  /** Identity is provable only when boot id and start ticks both match. */
  identityMatches(record: ProcessRecord): boolean {
    if (record.bootId === null || record.startTicks === null) return false;
    return sameProcess({ pid: record.pid, startTicks: record.startTicks, bootId: record.bootId });
  }
}

// Not unref'd: an unref'd timer lets Node exit before the poll resolves when the
// supervisor is the only pending work, leaving the await unsettled.
function sleep(ms: number): Promise<void> { return new Promise(resolve => { setTimeout(resolve, ms); }); }
