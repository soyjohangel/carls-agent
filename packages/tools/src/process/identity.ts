import { readFileSync } from 'node:fs';

// Process identity helpers. A PID alone is not an identity: the kernel reuses
// PIDs, so every signal decision must also compare the process start time and
// the machine boot id. Linux only; other platforms return null and callers must
// treat identity as unproven.

let cachedBootId: string | null | undefined;

export function bootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  try { cachedBootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
  catch { cachedBootId = null; }
  return cachedBootId;
}

/** Kernel start time of a process in clock ticks since boot, or null if unknown/gone. */
export function processStartTicks(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    // Fields after the comm field start at field 3; starttime is field 22.
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch { return null; }
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export interface ProcessIdentity { pid: number; startTicks: string | null; bootId: string | null }

export function identify(pid: number): ProcessIdentity {
  return { pid, startTicks: processStartTicks(pid), bootId: bootId() };
}

/**
 * True only when we can positively prove the running process is the recorded one.
 * Unknown identity is treated as "not proven", never as "same process".
 */
export function sameProcess(recorded: ProcessIdentity): boolean {
  if (!processAlive(recorded.pid)) return false;
  if (recorded.bootId === null || recorded.startTicks === null) return false;
  const currentBoot = bootId();
  if (currentBoot === null || currentBoot !== recorded.bootId) return false;
  return processStartTicks(recorded.pid) === recorded.startTicks;
}
