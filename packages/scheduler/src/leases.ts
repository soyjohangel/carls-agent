import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '@carls/storage';

// Leases with fencing tokens. A worker that lost its lease must not be able to
// write results: every write presents (leaseId, epoch) and is rejected unless it
// is still the current, unexpired lease for that task.

export const leaseSchema = z.object({
  id: z.string(), taskId: z.string(), runId: z.string(), workerId: z.string(),
  epoch: z.number().int().positive(), acquiredAt: z.number(), heartbeatAt: z.number(),
  expiresAt: z.number(), releasedAt: z.number().nullable()
}).strict();
export type Lease = z.infer<typeof leaseSchema>;

export class LeaseLostError extends Error {
  constructor(taskId: string, epoch: number) { super(`Lease lost for task ${taskId} at epoch ${epoch}; worker must stop without writing results`); }
}

export interface LeaseOptions { ttlMs?: number; now?: () => number }

interface LeaseRow { id: string; task_id: string; run_id: string; worker_id: string; epoch: number; acquired_at: number; heartbeat_at: number; expires_at: number; released_at: number | null }
const toLease = (row: LeaseRow): Lease => leaseSchema.parse({ id: row.id, taskId: row.task_id, runId: row.run_id, workerId: row.worker_id, epoch: row.epoch, acquiredAt: row.acquired_at, heartbeatAt: row.heartbeat_at, expiresAt: row.expires_at, releasedAt: row.released_at });

export class LeaseManager {
  private readonly ttlMs: number;
  private readonly now: () => number;
  constructor(private readonly database: Database, options: LeaseOptions = {}) {
    this.ttlMs = options.ttlMs ?? 30_000;
    if (this.ttlMs < 1000 || this.ttlMs > 300_000) throw new Error('Lease TTL must be in [1000, 300000] ms');
    this.now = options.now ?? (() => Date.now());
  }

  /** Current unexpired lease for a task, if any. */
  current(taskId: string): Lease | null {
    const row = this.database.db.prepare('SELECT * FROM leases WHERE task_id=? AND released_at IS NULL AND expires_at>? ORDER BY epoch DESC LIMIT 1').get(taskId, this.now()) as LeaseRow | undefined;
    return row ? toLease(row) : null;
  }

  /** Highest epoch ever issued for a task, including released leases. */
  latestEpoch(taskId: string): number {
    const row = this.database.db.prepare('SELECT COALESCE(MAX(epoch),0) AS epoch FROM leases WHERE task_id=?').get(taskId) as { epoch: number };
    return row.epoch;
  }

  acquire(taskId: string, runId: string, workerId: string): Lease {
    return this.database.transaction(() => {
      const active = this.current(taskId);
      if (active) throw new Error(`Task ${taskId} is already leased by ${active.workerId} until ${new Date(active.expiresAt).toISOString()}`);
      const now = this.now();
      const lease: Lease = { id: randomUUID(), taskId, runId, workerId, epoch: this.latestEpoch(taskId) + 1, acquiredAt: now, heartbeatAt: now, expiresAt: now + this.ttlMs, releasedAt: null };
      this.database.db.prepare('INSERT INTO leases(id,task_id,run_id,worker_id,epoch,acquired_at,heartbeat_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(lease.id, lease.taskId, lease.runId, lease.workerId, lease.epoch, lease.acquiredAt, lease.heartbeatAt, lease.expiresAt);
      this.database.db.prepare('UPDATE tasks SET lease_id=?, state=?, updated_at=? WHERE id=?').run(lease.id, 'running', new Date(now).toISOString(), taskId);
      return lease;
    });
  }

  heartbeat(lease: Lease): Lease {
    const now = this.now();
    const result = this.database.db.prepare('UPDATE leases SET heartbeat_at=?, expires_at=? WHERE id=? AND released_at IS NULL AND epoch=? AND expires_at>?')
      .run(now, now + this.ttlMs, lease.id, lease.epoch, now);
    if (result.changes !== 1) throw new LeaseLostError(lease.taskId, lease.epoch);
    lease.heartbeatAt = now;
    lease.expiresAt = now + this.ttlMs;
    return lease;
  }

  /** Fencing check. Throws unless this exact lease is still current. */
  assert(lease: Lease): void {
    const active = this.current(lease.taskId);
    if (!active || active.id !== lease.id || active.epoch !== lease.epoch) throw new LeaseLostError(lease.taskId, lease.epoch);
  }

  /**
   * Run a write inside the fencing boundary. The assertion and the write share
   * one short transaction, so a lease cannot expire between check and write.
   */
  fenced<T>(lease: Lease, write: () => T): T {
    return this.database.transaction(() => { this.assert(lease); return write(); });
  }

  release(lease: Lease): void {
    this.database.db.prepare('UPDATE leases SET released_at=? WHERE id=? AND released_at IS NULL').run(this.now(), lease.id);
    this.database.db.prepare('UPDATE tasks SET lease_id=NULL WHERE id=? AND lease_id=?').run(lease.taskId, lease.id);
  }

  /** Expired leases are marked released so a new worker can take over at a higher epoch. */
  reapExpired(): Lease[] {
    const now = this.now();
    return this.database.transaction(() => {
      const rows = this.database.db.prepare('SELECT * FROM leases WHERE released_at IS NULL AND expires_at<=?').all(now) as unknown as LeaseRow[];
      for (const row of rows) {
        this.database.db.prepare('UPDATE leases SET released_at=? WHERE id=?').run(now, row.id);
        this.database.db.prepare('UPDATE tasks SET lease_id=NULL, state=? WHERE id=? AND lease_id=?').run('pending', row.task_id, row.id);
      }
      return rows.map(toLease);
    });
  }
}
