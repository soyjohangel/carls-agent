import { randomUUID } from 'node:crypto';
import type { Database } from '@carls/storage';
import { LeaseManager, type Lease } from './leases.js';
import { backoffDelay, classifyFailure, type BackoffOptions, type FailureInfo } from './backoff.js';

// Persistent task queue with an acyclic dependency graph, priority and
// round-robin fairness across runs. Exactly one worker by default; the three
// worker limit is reserved for Phase 3 and enforced here.

export type TaskState = 'pending' | 'running' | 'completed' | 'blocked' | 'failed' | 'cancelled';

export interface TaskRecord {
  id: string; runId: string; state: TaskState; priority: number;
  attempts: number; maxAttempts: number; notBefore: number | null; leaseId: string | null;
}

export interface SchedulerOptions {
  maxConcurrentWorkers?: number;
  leases?: LeaseManager;
  backoff?: BackoffOptions;
  now?: () => number;
}

export class CycleError extends Error {}

interface TaskRow { id: string; run_id: string; state: TaskState; priority: number; attempts: number; max_attempts: number; not_before: number | null; lease_id: string | null }
const toTask = (row: TaskRow): TaskRecord => ({ id: row.id, runId: row.run_id, state: row.state, priority: row.priority, attempts: row.attempts, maxAttempts: row.max_attempts, notBefore: row.not_before, leaseId: row.lease_id });

export class Scheduler {
  readonly leases: LeaseManager;
  readonly maxConcurrentWorkers: number;
  private readonly backoff: BackoffOptions;
  private readonly now: () => number;
  private lastRunId: string | null = null;

  constructor(private readonly database: Database, options: SchedulerOptions = {}) {
    this.maxConcurrentWorkers = options.maxConcurrentWorkers ?? 1;
    if (!Number.isInteger(this.maxConcurrentWorkers) || this.maxConcurrentWorkers < 1 || this.maxConcurrentWorkers > 3) throw new Error('maxConcurrentWorkers must be in [1, 3]; more than one worker is reserved for Phase 3');
    this.now = options.now ?? (() => Date.now());
    this.leases = options.leases ?? new LeaseManager(database, { now: this.now });
    this.backoff = options.backoff ?? {};
  }

  /** Add a dependency edge, rejecting anything that would create a cycle. */
  depend(taskId: string, dependsOn: string): void {
    if (taskId === dependsOn) throw new CycleError(`Task ${taskId} cannot depend on itself`);
    this.database.transaction(() => {
      // Adding taskId -> dependsOn creates a cycle iff taskId is already reachable
      // from dependsOn by following existing edges.
      const seen = new Set<string>();
      const stack = [dependsOn];
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (current === taskId) throw new CycleError(`Dependency ${taskId} -> ${dependsOn} would create a cycle`);
        if (seen.has(current)) continue;
        seen.add(current);
        const rows = this.database.db.prepare('SELECT depends_on FROM task_dependencies WHERE task_id=?').all(current) as { depends_on: string }[];
        for (const row of rows) stack.push(row.depends_on);
      }
      this.database.db.prepare('INSERT INTO task_dependencies(task_id,depends_on) VALUES (?,?) ON CONFLICT DO NOTHING').run(taskId, dependsOn);
    });
  }

  dependencies(taskId: string): string[] {
    return (this.database.db.prepare('SELECT depends_on FROM task_dependencies WHERE task_id=?').all(taskId) as { depends_on: string }[]).map(row => row.depends_on);
  }

  task(taskId: string): TaskRecord {
    const row = this.database.db.prepare('SELECT id,run_id,state,priority,attempts,max_attempts,not_before,lease_id FROM tasks WHERE id=?').get(taskId) as TaskRow | undefined;
    if (!row) throw new Error(`tasks record not found: ${taskId}`);
    return toTask(row);
  }

  setPriority(taskId: string, priority: number): void {
    if (!Number.isInteger(priority) || priority < -100 || priority > 100) throw new Error('priority must be an integer in [-100, 100]');
    this.database.db.prepare('UPDATE tasks SET priority=?, updated_at=? WHERE id=?').run(priority, new Date(this.now()).toISOString(), taskId);
  }

  /** Tasks whose dependencies are all completed and whose delay has elapsed. */
  ready(limit = 64): TaskRecord[] {
    const now = this.now();
    const rows = this.database.db.prepare(`
      SELECT t.id,t.run_id,t.state,t.priority,t.attempts,t.max_attempts,t.not_before,t.lease_id
      FROM tasks t
      WHERE t.state='pending' AND (t.not_before IS NULL OR t.not_before<=?)
        AND NOT EXISTS (
          SELECT 1 FROM task_dependencies d JOIN tasks dep ON dep.id=d.depends_on
          WHERE d.task_id=t.id AND dep.state<>'completed'
        )
      ORDER BY t.priority DESC, t.rowid ASC LIMIT ?`).all(now, limit) as unknown as TaskRow[];
    return rows.map(toTask);
  }

  /**
   * Pick the next task, rotating between runs so one busy run cannot starve
   * others. Higher priority wins within the same fairness rotation.
   */
  next(): TaskRecord | null {
    const candidates = this.ready(256);
    if (candidates.length === 0) return null;
    const byRun = new Map<string, TaskRecord[]>();
    for (const candidate of candidates) {
      const list = byRun.get(candidate.runId) ?? [];
      list.push(candidate);
      byRun.set(candidate.runId, list);
    }
    const runIds = [...byRun.keys()].sort();
    const startIndex = this.lastRunId === null ? 0 : (runIds.indexOf(this.lastRunId) + 1) % runIds.length;
    const chosenRun = runIds[startIndex] ?? runIds[0]!;
    const chosen = byRun.get(chosenRun)![0]!;
    this.lastRunId = chosenRun;
    return chosen;
  }

  activeWorkerCount(): number {
    const row = this.database.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL AND expires_at>?").get(this.now()) as { n: number };
    return row.n;
  }

  /** Claim the next task for a worker, respecting the concurrency limit. */
  claimNext(workerId: string): { task: TaskRecord; lease: Lease } | null {
    this.leases.reapExpired();
    if (this.activeWorkerCount() >= this.maxConcurrentWorkers) return null;
    const task = this.next();
    if (!task) return null;
    const lease = this.leases.acquire(task.id, task.runId, workerId);
    this.database.db.prepare('UPDATE tasks SET attempts=attempts+1, updated_at=? WHERE id=?').run(new Date(this.now()).toISOString(), task.id);
    return { task: this.task(task.id), lease };
  }

  /** Claim a specific task (used when a run is resumed explicitly by an operator). */
  claimTask(taskId: string, workerId: string): { task: TaskRecord; lease: Lease } | null {
    this.leases.reapExpired();
    if (this.activeWorkerCount() >= this.maxConcurrentWorkers) return null;
    const task = this.task(taskId);
    if (task.state !== 'pending') return null;
    if (task.notBefore !== null && task.notBefore > this.now()) return null;
    const lease = this.leases.acquire(task.id, task.runId, workerId);
    this.database.db.prepare('UPDATE tasks SET attempts=attempts+1, updated_at=? WHERE id=?').run(new Date(this.now()).toISOString(), task.id);
    return { task: this.task(task.id), lease };
  }

  /** Complete a task only if the worker still holds the lease (fenced write). */
  complete(lease: Lease): void {
    this.leases.fenced(lease, () => {
      this.database.db.prepare('UPDATE tasks SET state=?, lease_id=NULL, updated_at=? WHERE id=?').run('completed', new Date(this.now()).toISOString(), lease.taskId);
    });
    this.leases.release(lease);
  }

  /**
   * Record a failure. Transient failures schedule a retry with backoff until
   * maxAttempts; permanent failures fail immediately; ambiguous failures block
   * for human review and are never retried automatically.
   */
  fail(lease: Lease, info: FailureInfo): { disposition: 'retry' | 'failed' | 'blocked'; delayMs: number; failureClass: string } {
    const failureClass = classifyFailure(info);
    const task = this.task(lease.taskId);
    const result = this.leases.fenced(lease, () => {
      if (failureClass === 'ambiguous') {
        this.database.db.prepare('UPDATE tasks SET state=?, lease_id=NULL, updated_at=? WHERE id=?').run('blocked', new Date(this.now()).toISOString(), lease.taskId);
        return { disposition: 'blocked' as const, delayMs: 0, failureClass };
      }
      if (failureClass === 'permanent' || task.attempts >= task.maxAttempts) {
        this.database.db.prepare('UPDATE tasks SET state=?, lease_id=NULL, updated_at=? WHERE id=?').run('failed', new Date(this.now()).toISOString(), lease.taskId);
        return { disposition: 'failed' as const, delayMs: 0, failureClass };
      }
      const { delayMs } = backoffDelay(task.attempts, this.backoff, info.retryAfterMs ?? null);
      this.database.db.prepare('UPDATE tasks SET state=?, lease_id=NULL, not_before=?, updated_at=? WHERE id=?').run('pending', this.now() + delayMs, new Date(this.now()).toISOString(), lease.taskId);
      return { disposition: 'retry' as const, delayMs, failureClass };
    });
    this.leases.release(lease);
    return result;
  }

  /** Unblock a task after human review. Never called automatically. */
  resumeBlocked(taskId: string): void {
    this.database.db.prepare("UPDATE tasks SET state='pending', not_before=NULL, attempts=0, updated_at=? WHERE id=? AND state='blocked'").run(new Date(this.now()).toISOString(), taskId);
  }

  cancel(taskId: string): void {
    this.database.db.prepare("UPDATE tasks SET state='cancelled', lease_id=NULL, updated_at=? WHERE id=? AND state IN ('pending','blocked')").run(new Date(this.now()).toISOString(), taskId);
  }
}

export function newTaskId(): string { return `task_${randomUUID()}`; }
