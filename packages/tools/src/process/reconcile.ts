import type { Repository } from '@carls/storage';
import { ProcessSupervisor, type ProcessRecord } from './supervisor.js';

// Reconciliation at daemon start. Any process recorded as active by a previous
// daemon instance is either still ours (and must be terminated or adopted) or
// gone. Nothing is signalled on the basis of a PID alone.

export type ReconciliationOutcome =
  | { record: ProcessRecord; action: 'terminated'; detail: string }
  | { record: ProcessRecord; action: 'lost'; detail: string }
  | { record: ProcessRecord; action: 'review'; detail: string };

export interface ReconcileOptions {
  /** 'kill' terminates proven orphans; 'review' only records them. */
  policy?: 'kill' | 'review';
  graceMs?: number;
  now?: () => number;
}

export async function reconcileProcesses(repository: Repository, options: ReconcileOptions = {}): Promise<ReconciliationOutcome[]> {
  const supervisor = new ProcessSupervisor(repository, options.now);
  const policy = options.policy ?? 'kill';
  const outcomes: ReconciliationOutcome[] = [];
  for (const record of supervisor.active()) {
    if (!supervisor.identityMatches(record)) {
      repository.database.db.prepare('UPDATE processes SET state=?, finished_at=? WHERE id=?').run('lost', new Date().toISOString(), record.id);
      repository.events.append(record.runId, { type: 'process.lost', payload: { processId: record.id, pid: record.pid, reason: 'Identity not provable after restart (process gone, PID reused, or different boot)' } });
      outcomes.push({ record, action: 'lost', detail: 'Identity not provable; recorded as lost, no signal sent' });
      continue;
    }
    if (policy === 'review') {
      repository.database.db.prepare('UPDATE processes SET state=? WHERE id=?').run('orphaned', record.id);
      repository.events.append(record.runId, { type: 'process.orphaned', payload: { processId: record.id, pid: record.pid, reason: 'Orphan retained for operator review by policy' } });
      outcomes.push({ record, action: 'review', detail: 'Orphan retained for review' });
      continue;
    }
    const result = await supervisor.terminate(record.id, options.graceMs ?? 500);
    if (result.verified) {
      repository.database.db.prepare('UPDATE processes SET state=? WHERE id=?').run('reaped', record.id);
      repository.events.append(record.runId, { type: 'process.reaped', payload: { processId: record.id, pid: record.pid, reason: result.reason } });
      outcomes.push({ record, action: 'terminated', detail: result.reason });
    } else {
      repository.events.append(record.runId, { type: 'process.orphaned', payload: { processId: record.id, pid: record.pid, reason: result.reason } });
      outcomes.push({ record, action: 'review', detail: result.reason });
    }
  }
  return outcomes;
}
