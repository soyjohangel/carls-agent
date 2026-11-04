import { readFileSync, writeFileSync, unlinkSync, existsSync, openSync, closeSync } from 'node:fs';
import { tmpdir, loadavg, cpus, totalmem } from 'node:os';
import { join } from 'node:path';

// Mutual exclusion between the soak and the heavy gates.
//
// Phase 3.1b incident: a 2-hour soak ran concurrently with the clean-checkout
// gate (which installs and runs a whole nested test suite) on a 2-CPU / 2 GB
// host. Available memory fell to 15 MiB, 33% of the soak elapsed in stalls, and
// one health check failed. The numbers from that run were not usable.
//
// This module makes that class of mistake structurally impossible: heavy work
// takes the same exclusive lock, and the soak refuses to start on a busy host.

export const LOCK_PATH = process.env.CARLS_GATE_LOCK ?? join(tmpdir(), 'carls-host-gate.lock');

export function hostMetrics() {
  const cpuCount = cpus().length;
  let availableMiB = null;
  try {
    const info = readFileSync('/proc/meminfo', 'utf8');
    const match = /MemAvailable:\s+(\d+) kB/.exec(info);
    if (match) availableMiB = Math.round(Number(match[1]) / 1024);
  } catch { /* non-Linux: fall back to total only */ }
  return {
    cpuCount,
    load1: Number(loadavg()[0].toFixed(2)),
    loadPerCpu: Number((loadavg()[0] / cpuCount).toFixed(2)),
    totalMiB: Math.round(totalmem() / 1048576),
    availableMiB
  };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

export function readLock() {
  if (!existsSync(LOCK_PATH)) return null;
  try { return JSON.parse(readFileSync(LOCK_PATH, 'utf8')); } catch { return { name: 'unreadable', pid: null }; }
}

/**
 * Take the exclusive host lock. Never steals a live lock: a stale lock is only
 * reclaimed when its owning pid is provably gone.
 */
export function acquireGateLock(name, { waitMs = 0, pollMs = 1000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(LOCK_PATH, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify({ name, pid: process.pid, startedAt: new Date().toISOString() })); }
      finally { closeSync(fd); }
      let released = false;
      return () => { if (released) return; released = true; try { unlinkSync(LOCK_PATH); } catch { /* already gone */ } };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const holder = readLock();
      if (holder && holder.pid !== null && !pidAlive(holder.pid)) {
        try { unlinkSync(LOCK_PATH); } catch { /* raced with another reclaimer */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`host gate lock is held by ${holder?.name ?? 'unknown'} (pid ${holder?.pid ?? '?'}). ` +
          'Heavy gates and the soak must not run at the same time. Wait for it to finish or remove a stale lock deliberately.');
      }
      const until = Math.min(pollMs, Math.max(0, deadline - Date.now()));
      const shared = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(shared), 0, 0, until);
    }
  }
}

export const DEFAULT_IDLE_LIMITS = { maxLoadPerCpu: 0.5, minAvailableMiB: 700 };

/**
 * Precondition for a trustworthy soak: the host must be quiet BEFORE starting.
 * Returns a report instead of throwing so the caller can persist the reason.
 */
export function checkHostIdle(limits = {}) {
  const thresholds = { ...DEFAULT_IDLE_LIMITS, ...limits };
  const metrics = hostMetrics();
  const reasons = [];
  if (metrics.loadPerCpu > thresholds.maxLoadPerCpu) {
    reasons.push(`load per CPU ${metrics.loadPerCpu} exceeds ${thresholds.maxLoadPerCpu}`);
  }
  if (metrics.availableMiB !== null && metrics.availableMiB < thresholds.minAvailableMiB) {
    reasons.push(`available memory ${metrics.availableMiB} MiB is below ${thresholds.minAvailableMiB} MiB`);
  }
  const holder = readLock();
  if (holder) reasons.push(`host gate lock held by ${holder.name} (pid ${holder.pid})`);
  return { idle: reasons.length === 0, metrics, thresholds, reasons };
}

/**
 * Classify a finished soak. Measurement validity and product outcome are kept
 * apart on purpose: a valid measurement can still reveal a real failure, and an
 * invalid measurement must never be quoted as a performance result.
 */
export function percentile(values, fraction) {
  const clean = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const rank = Math.ceil(fraction * clean.length) - 1;
  return clean[Math.min(Math.max(rank, 0), clean.length - 1)];
}

/** p50/p95/p99/max plus the sample size, so no percentile is quoted without n. */
export function distribution(values) {
  const clean = values.filter(value => Number.isFinite(value));
  return {
    n: clean.length,
    p50: percentile(clean, 0.5), p95: percentile(clean, 0.95), p99: percentile(clean, 0.99),
    max: clean.length > 0 ? Math.max(...clean) : null,
    min: clean.length > 0 ? Math.min(...clean) : null
  };
}

export function classifySoak({ durationS, samples, failures, stallThresholdS = 60, maxStallFraction = 0.05, maxSingleStallS = 120, expectedIntervalS = 5, precondition }) {
  const gaps = [];
  for (let index = 1; index < samples.length; index += 1) {
    const dt = samples[index].elapsedS - samples[index - 1].elapsedS;
    gaps.push({ dt, from: samples[index - 1].elapsedS, to: samples[index].elapsedS });
  }
  const stalls = gaps.filter(gap => gap.dt > stallThresholdS);
  const stalledSeconds = stalls.reduce((total, gap) => total + (gap.dt - expectedIntervalS), 0);
  const stallFraction = durationS > 0 ? stalledSeconds / durationS : 0;
  const medianGap = gaps.length > 0 ? [...gaps].sort((a, b) => a.dt - b.dt)[Math.floor(gaps.length / 2)].dt : null;

  const invalidReasons = [];
  if (precondition && !precondition.idle) invalidReasons.push(`host was not idle at start: ${precondition.reasons.join('; ')}`);
  if (stallFraction > maxStallFraction) {
    invalidReasons.push(`stalled ${(stallFraction * 100).toFixed(1)}% of the run (${stalledSeconds}s in ${stalls.length} gaps > ${stallThresholdS}s), above the ${(maxStallFraction * 100).toFixed(0)}% validity threshold`);
  }
  const largest = stalls.length > 0 ? Math.max(...stalls.map(gap => gap.dt)) : (gaps.length > 0 ? Math.max(...gaps.map(gap => gap.dt)) : 0);
  if (largest > maxSingleStallS) {
    invalidReasons.push(`single stall of ${largest}s exceeds the ${maxSingleStallS}s maximum, even if the total fraction were acceptable`);
  }
  if (samples.length < 2) invalidReasons.push('fewer than two samples; no interval evidence');

  const measurementValidity = invalidReasons.length === 0 ? 'VALID' : 'INVALID';
  const outcome = failures === 0 ? 'PASS' : 'FAIL';
  return {
    measurementValidity,
    outcome,
    validity: measurementValidity === 'VALID' && outcome === 'PASS' ? 'VALID' : 'INVALID',
    invalidReasons,
    stall: {
      thresholdS: stallThresholdS, maxStallFraction, maxSingleStallS, expectedIntervalS,
      count: stalls.length, stalledSeconds, stallFraction: Number(stallFraction.toFixed(4)),
      medianGapS: medianGap, largestSingleStallS: largest,
      // Every stall with its temporal window, not just the worst few.
      windows: stalls.map(gap => ({ fromS: gap.from, toS: gap.to, durationS: gap.dt })),
      largestGaps: [...stalls].sort((a, b) => b.dt - a.dt).slice(0, 5),
      intervalDistributionS: distribution(gaps.map(gap => gap.dt))
    }
  };
}
