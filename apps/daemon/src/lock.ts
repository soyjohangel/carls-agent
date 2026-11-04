import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { bootId, processAlive, processStartTicks, sameProcess } from '@carls/tools';

// Single-writer lock for a state directory. The daemon owns every SQLite write,
// so exactly one daemon may hold this lock. A lock left by a dead process (or by
// a process from a previous boot, or by a reused PID) is recovered; a lock held
// by a provably live daemon is never stolen.

export const lockSchema = z.object({
  schemaVersion: z.literal(1),
  token: z.string().uuid(),
  pid: z.number().int().positive(),
  startTicks: z.string().nullable(),
  bootId: z.string().nullable(),
  startedAt: z.string(),
  workspace: z.string(),
  stateDir: z.string()
}).strict();
export type LockRecord = z.infer<typeof lockSchema>;

export class LockError extends Error {}

export interface AcquiredLock { path: string; record: LockRecord; release: () => void }

function readLock(path: string): LockRecord | null {
  try { return lockSchema.parse(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { return null; }
}

function holderIsLive(record: LockRecord): boolean {
  // Identity must be provable. If we cannot read start ticks (non-Linux), fall
  // back to liveness only, which is conservative: it refuses to steal the lock.
  if (record.bootId !== null && record.startTicks !== null) return sameProcess(record);
  return processAlive(record.pid);
}

export function acquireLock(stateDir: string, workspace: string): AcquiredLock {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, 'daemon.lock');
  const recoveryMutex = join(stateDir, 'daemon.lock.recovering');
  const record: LockRecord = {
    schemaVersion: 1, token: randomUUID(), pid: process.pid,
    startTicks: processStartTicks(process.pid), bootId: bootId(),
    startedAt: new Date().toISOString(), workspace, stateDir
  };

  const create = (): boolean => {
    let fd: number;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
    try { writeFileSync(fd, JSON.stringify(record, null, 2) + '\n'); } finally { closeSync(fd); }
    return true;
  };

  if (!create()) {
    const existing = readLock(path);
    if (existing && holderIsLive(existing)) {
      throw new LockError(`Another CARLS daemon holds this state directory (pid ${existing.pid}, started ${existing.startedAt}, workspace ${existing.workspace}). Use that daemon or choose a different --state-dir.`);
    }
    // Stale or unreadable. Serialise recovery so two starters cannot both
    // delete and recreate the lock and end up believing they both own it.
    try { mkdirSync(recoveryMutex); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new LockError('Another process is recovering a stale daemon lock; retry in a moment.');
      throw error;
    }
    try {
      const current = readLock(path);
      if (current && holderIsLive(current)) throw new LockError(`Another CARLS daemon holds this state directory (pid ${current.pid}).`);
      try { unlinkSync(path); } catch { /* already gone */ }
      if (!create()) throw new LockError('Lost the race to acquire the daemon lock; retry.');
    } finally {
      try { rmdirSync(recoveryMutex); } catch { /* best effort */ }
    }
  }

  let released = false;
  return {
    path, record,
    release: () => {
      if (released) return;
      released = true;
      const current = readLock(path);
      // Only remove our own lock; never delete a successor's.
      if (current?.token === record.token) { try { unlinkSync(path); } catch { /* best effort */ } }
    }
  };
}
