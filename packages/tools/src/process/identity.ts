import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Process identity helpers. A PID alone is not an identity: the kernel reuses
// PIDs, so every signal decision must also compare the process start time and
// the machine boot id. Linux only; other platforms return null and callers must
// treat identity as unproven. macOS uses `sysctl kern.boottime` plus `ps -o lstart`,
// which is implemented but NOT verified in this environment (Linux only).

let cachedBootId: string | null | undefined;

export function bootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    if (process.platform === 'linux') cachedBootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    else if (process.platform === 'darwin') cachedBootId = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 3000 }).trim();
    else cachedBootId = null; // Windows and others: identity cannot be proven, so no signals are permitted.
  } catch { cachedBootId = null; }
  return cachedBootId;
}

/** Kernel start time of a process in clock ticks since boot, or null if unknown/gone. */
export function processStartTicks(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'darwin') {
    try {
      const started = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 3000 }).trim();
      return started.length > 0 ? started : null;
    } catch { return null; }
  }
  if (process.platform !== 'linux') return null;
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

export type SupervisionSupport = 'verified' | 'implemented-unverified' | 'unsupported';

export function supervisionSupport(): { platform: string; identity: SupervisionSupport; processGroups: SupervisionSupport; note: string } {
  if (process.platform === 'linux') return { platform: 'linux', identity: 'verified', processGroups: 'verified', note: 'Identity via /proc start ticks + boot id; group signals verified on this host.' };
  if (process.platform === 'darwin') return { platform: 'darwin', identity: 'implemented-unverified', processGroups: 'implemented-unverified', note: 'macOS identity and group signals are implemented but have NOT been executed in this environment.' };
  return { platform: process.platform, identity: 'unsupported', processGroups: 'unsupported', note: 'Process supervision is unsupported on this platform. Windows is explicitly not supported; identity cannot be proven so no signals will be sent.' };
}
