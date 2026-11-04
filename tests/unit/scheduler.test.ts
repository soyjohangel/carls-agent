import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@carls/storage';
import { LeaseManager, LeaseLostError, Scheduler, CycleError, LoopDetector, backoffDelay, classifyFailure, describeVerdict, parseRetryAfter } from '@carls/scheduler';

// A simulated clock keeps lease and backoff tests deterministic.
class Clock { constructor(public value = 1_000_000) {} now = (): number => this.value; advance(ms: number): void { this.value += ms; } }

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(clock = new Clock()): { database: Database; scheduler: Scheduler; leases: LeaseManager; clock: Clock } {
  const dir = mkdtempSync(join(tmpdir(), 'carls-sched-'));
  const database = new Database(dir);
  const leases = new LeaseManager(database, { ttlMs: 5000, now: clock.now });
  const scheduler = new Scheduler(database, { leases, now: clock.now, backoff: { baseMs: 100, maxMs: 5000, random: () => 0.5 } });
  const now = new Date(clock.now()).toISOString();
  database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?)').run('ws', '/tmp/sched', now);
  database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run('sess', 'ws', now);
  cleanups.push(() => { database.close(); rmSync(dir, { recursive: true, force: true }); });
  return { database, scheduler, leases, clock };
}

function addRun(database: Database, runId: string, clock: Clock): void {
  database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run(runId, 'ws', 'sess', '{}', 'running', new Date(clock.now()).toISOString());
}
function addTask(database: Database, taskId: string, runId: string, clock: Clock, priority = 0): void {
  database.db.prepare('INSERT INTO tasks(id,run_id,data,state,priority) VALUES (?,?,?,?,?)').run(taskId, runId, '{}', 'pending', priority);
  void clock;
}

describe('leases and fencing tokens', () => {
  test('a worker that lost its lease cannot write results; the new worker can', () => {
    const clock = new Clock();
    const { database, scheduler, leases, clock: c } = fixture(clock);
    addRun(database, 'run1', c); addTask(database, 't1', 'run1', c);

    const first = scheduler.claimNext('worker-a')!;
    expect(first.lease.epoch).toBe(1);
    // Worker A stops heartbeating; its lease expires and is reaped.
    c.advance(6000);
    const reaped = leases.reapExpired();
    expect(reaped.map(lease => lease.id)).toContain(first.lease.id);

    const second = scheduler.claimNext('worker-b')!;
    expect(second.lease.epoch).toBe(2);
    expect(second.lease.epoch).toBeGreaterThan(first.lease.epoch);

    // The stale worker must be fenced out of every write path.
    expect(() => scheduler.complete(first.lease)).toThrow(LeaseLostError);
    expect(() => scheduler.fail(first.lease, { status: 500 })).toThrow(LeaseLostError);
    expect(() => leases.heartbeat(first.lease)).toThrow(LeaseLostError);
    expect(() => leases.fenced(first.lease, () => database.db.prepare('UPDATE tasks SET state=? WHERE id=?').run('completed', 't1'))).toThrow(LeaseLostError);
    expect(scheduler.task('t1').state).toBe('running');

    // The current worker completes normally.
    scheduler.complete(second.lease);
    expect(scheduler.task('t1').state).toBe('completed');
  });

  test('heartbeat extends the lease and keeps the epoch stable', () => {
    const clock = new Clock();
    const { database, scheduler, leases, clock: c } = fixture(clock);
    addRun(database, 'run1', c); addTask(database, 't1', 'run1', c);
    const claim = scheduler.claimNext('worker-a')!;
    c.advance(4000);
    const renewed = leases.heartbeat(claim.lease);
    expect(renewed.epoch).toBe(1);
    expect(renewed.expiresAt).toBe(c.now() + 5000);
    c.advance(4000);
    expect(leases.current('t1')?.id).toBe(claim.lease.id);
    scheduler.complete(claim.lease);
    expect(scheduler.task('t1').state).toBe('completed');
  });

  test('two workers cannot hold the same task simultaneously', () => {
    const clock = new Clock();
    const { database, scheduler, leases, clock: c } = fixture(clock);
    addRun(database, 'run1', c); addTask(database, 't1', 'run1', c);
    scheduler.claimNext('worker-a');
    expect(() => leases.acquire('t1', 'run1', 'worker-b')).toThrow(/already leased/);
  });

  test('concurrency limit defaults to one and rejects more than three', () => {
    const clock = new Clock();
    const { database, scheduler, clock: c } = fixture(clock);
    addRun(database, 'run1', c); addTask(database, 't1', 'run1', c); addTask(database, 't2', 'run1', c);
    expect(scheduler.claimNext('worker-a')).not.toBeNull();
    expect(scheduler.claimNext('worker-b')).toBeNull();
    expect(() => new Scheduler(database, { maxConcurrentWorkers: 4 })).toThrow(/reserved for Phase 3/);
  });
});

describe('dependency graph', () => {
  test('a circular dependency is rejected and no edge is written', () => {
    const clock = new Clock();
    const { database, scheduler, clock: c } = fixture(clock);
    addRun(database, 'run1', c);
    for (const id of ['a', 'b', 'c']) addTask(database, id, 'run1', c);
    scheduler.depend('a', 'b');
    scheduler.depend('b', 'c');
    expect(() => scheduler.depend('c', 'a')).toThrow(CycleError);
    expect(scheduler.dependencies('c')).toEqual([]);
    expect(() => scheduler.depend('a', 'a')).toThrow(CycleError);
  });

  test('a task only becomes ready when every dependency completed', () => {
    const clock = new Clock();
    const { database, scheduler, clock: c } = fixture(clock);
    addRun(database, 'run1', c);
    addTask(database, 'build', 'run1', c); addTask(database, 'test', 'run1', c);
    scheduler.depend('test', 'build');
    expect(scheduler.ready().map(task => task.id)).toEqual(['build']);
    const claim = scheduler.claimNext('worker')!;
    expect(claim.task.id).toBe('build');
    scheduler.complete(claim.lease);
    expect(scheduler.ready().map(task => task.id)).toEqual(['test']);
  });

  test('priority orders within a run and fairness rotates across runs', () => {
    const clock = new Clock();
    const { database, scheduler, clock: c } = fixture(clock);
    addRun(database, 'run1', c); addRun(database, 'run2', c);
    addTask(database, 'low', 'run1', c, 0); addTask(database, 'high', 'run1', c, 10);
    addTask(database, 'other', 'run2', c, 0);
    const first = scheduler.next()!;
    const second = scheduler.next()!;
    expect(first.runId).not.toBe(second.runId);
    // Within run1 the higher priority task must be chosen first.
    const run1Choices = [first, second].filter(task => task.runId === 'run1');
    expect(run1Choices[0]!.id).toBe('high');
  });
});

describe('retry classification and backoff', () => {
  test('classification separates transient, permanent and ambiguous', () => {
    expect(classifyFailure({ status: 429 })).toBe('transient');
    expect(classifyFailure({ status: 503 })).toBe('transient');
    expect(classifyFailure({ code: 'ECONNRESET' })).toBe('transient');
    expect(classifyFailure({ status: 400 })).toBe('permanent');
    expect(classifyFailure({ status: 401 })).toBe('permanent');
    expect(classifyFailure({ message: 'Policy denied this action' })).toBe('permanent');
    expect(classifyFailure({ effectClass: 'external' })).toBe('ambiguous');
    expect(classifyFailure({ message: 'unrecognised failure' })).toBe('ambiguous');
  });

  test('exponential growth, cap and jitter range with a simulated clock', () => {
    const options = { baseMs: 100, maxMs: 1000, jitter: 'none' as const };
    expect(backoffDelay(1, options).delayMs).toBe(100);
    expect(backoffDelay(2, options).delayMs).toBe(200);
    expect(backoffDelay(3, options).delayMs).toBe(400);
    expect(backoffDelay(10, options).delayMs).toBe(1000);
    for (const sample of [0, 0.25, 0.5, 0.999]) {
      const full = backoffDelay(4, { baseMs: 100, maxMs: 1000, jitter: 'full', random: () => sample }).delayMs;
      expect(full).toBeGreaterThanOrEqual(0);
      expect(full).toBeLessThanOrEqual(800);
      const equal = backoffDelay(4, { baseMs: 100, maxMs: 1000, jitter: 'equal', random: () => sample }).delayMs;
      expect(equal).toBeGreaterThanOrEqual(400);
      expect(equal).toBeLessThanOrEqual(800);
    }
  });

  test('Retry-After is respected as a bounded floor', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(undefined)).toBeNull();
    expect(parseRetryAfter('not-a-date')).toBeNull();
    const now = Date.parse('2026-11-04T00:00:00Z');
    expect(parseRetryAfter('Wed, 04 Nov 2026 00:00:30 GMT', now)).toBe(30_000);
    const respected = backoffDelay(1, { baseMs: 100, maxMs: 1000, jitter: 'none' }, 5000);
    expect(respected.delayMs).toBe(5000);
    expect(respected.cappedByRetryAfter).toBe(true);
    const hostile = backoffDelay(1, { baseMs: 100, maxMs: 1000, jitter: 'none', maxRetryAfterMs: 10_000 }, 86_400_000);
    expect(hostile.delayMs).toBe(10_000);
  });

  test('transient failure retries with delay; permanent fails; ambiguous blocks', () => {
    const clock = new Clock();
    const { database, scheduler, clock: c } = fixture(clock);
    addRun(database, 'run1', c);
    addTask(database, 'transient', 'run1', c); addTask(database, 'permanent', 'run1', c); addTask(database, 'ambiguous', 'run1', c);

    const first = scheduler.claimNext('w')!;
    const outcome = scheduler.fail(first.lease, { status: 503 });
    expect(outcome.disposition).toBe('retry');
    expect(outcome.delayMs).toBeGreaterThan(0);
    expect(scheduler.task(first.task.id).state).toBe('pending');
    expect(scheduler.task(first.task.id).notBefore).toBe(c.now() + outcome.delayMs);
    expect(scheduler.ready().map(task => task.id)).not.toContain(first.task.id);
    c.advance(outcome.delayMs + 1);
    expect(scheduler.ready().map(task => task.id)).toContain(first.task.id);

    const permanent = scheduler.claimNext('w')!;
    const permanentTask = permanent.task.id;
    expect(scheduler.fail(permanent.lease, { status: 400 }).disposition).toBe('failed');
    expect(scheduler.task(permanentTask).state).toBe('failed');

    // Drain until the ambiguous fixture is claimed.
    for (let index = 0; index < 6; index++) {
      const claim = scheduler.claimNext('w');
      if (!claim) break;
      if (claim.task.id === 'ambiguous') {
        expect(scheduler.fail(claim.lease, { effectClass: 'external' }).disposition).toBe('blocked');
        break;
      }
      scheduler.complete(claim.lease);
    }
    expect(scheduler.task('ambiguous').state).toBe('blocked');
    // Blocked tasks never become ready on their own.
    c.advance(1_000_000);
    expect(scheduler.ready().map(task => task.id)).not.toContain('ambiguous');
    scheduler.resumeBlocked('ambiguous');
    expect(scheduler.task('ambiguous').state).toBe('pending');
  });

  test('attempts are capped and eventually fail instead of retrying forever', () => {
    const clock = new Clock();
    const { database, scheduler, clock: c } = fixture(clock);
    addRun(database, 'run1', c); addTask(database, 'flaky', 'run1', c);
    const dispositions: string[] = [];
    for (let round = 0; round < 5; round++) {
      const claim = scheduler.claimNext('w');
      if (!claim) break;
      const outcome = scheduler.fail(claim.lease, { status: 500 });
      dispositions.push(outcome.disposition);
      c.advance(10_000);
    }
    expect(dispositions).toEqual(['retry', 'retry', 'failed']);
    expect(scheduler.task('flaky').attempts).toBe(3);
    expect(scheduler.task('flaky').state).toBe('failed');
  });
});

describe('loop and no-progress detection', () => {
  test('identical normalized calls without state change are detected', () => {
    const clock = new Clock();
    const detector = new LoopDetector({ repeatLimit: 3, now: clock.now });
    const observation = { tool: 'fs.read', canonicalArguments: '{"path":"src/a.ts"}' };
    expect(detector.observe(observation, 'state-1').kind).toBe('ok');
    expect(detector.observe(observation, 'state-1').kind).toBe('ok');
    const verdict = detector.observe(observation, 'state-1');
    expect(verdict.kind).toBe('repeat');
    expect(describeVerdict(verdict)).toContain('identical normalized arguments');
  });

  test('a real state change resets the counters', () => {
    const clock = new Clock();
    const detector = new LoopDetector({ repeatLimit: 3, now: clock.now });
    const observation = { tool: 'fs.read', canonicalArguments: '{"path":"src/a.ts"}' };
    detector.observe(observation, 'state-1');
    detector.observe(observation, 'state-1');
    expect(detector.observe(observation, 'state-2').kind).toBe('ok');
    expect(detector.observe(observation, 'state-2').kind).toBe('ok');
    expect(detector.observe(observation, 'state-2').kind).toBe('repeat');
  });

  test('absence of progress over the window is reported', () => {
    const clock = new Clock();
    const detector = new LoopDetector({ repeatLimit: 100, noProgressMs: 5000, now: clock.now });
    detector.observe({ tool: 'fs.list', canonicalArguments: '{}' }, 'state-1');
    expect(detector.checkIdle().kind).toBe('ok');
    clock.advance(6000);
    const verdict = detector.checkIdle();
    expect(verdict.kind).toBe('no-progress');
    expect(describeVerdict(verdict)).toContain('pausing instead of consuming more budget');
    detector.progress('state-2');
    expect(detector.checkIdle().kind).toBe('ok');
  });
});
