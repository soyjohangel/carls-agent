import { createHash } from 'node:crypto';

// Detects a model/tool loop that burns budget without changing state. Two
// independent signals: identical normalized calls repeated, and absence of
// progress for a configurable window. Detection pauses the run with a reason;
// it never silently continues.

export interface LoopDetectorOptions {
  /** Identical normalized calls allowed before a loop is declared. */
  repeatLimit?: number;
  /** Window without a state change before a no-progress stall is declared. */
  noProgressMs?: number;
  now?: () => number;
}

export interface Observation { tool: string; canonicalArguments: string }
export type LoopVerdict =
  | { kind: 'ok' }
  | { kind: 'repeat'; tool: string; count: number; fingerprint: string }
  | { kind: 'no-progress'; silentMs: number };

const fingerprintOf = (observation: Observation): string =>
  createHash('sha256').update(`${observation.tool}\u0000${observation.canonicalArguments}`).digest('hex');

export class LoopDetector {
  private readonly repeatLimit: number;
  private readonly noProgressMs: number;
  private readonly now: () => number;
  private readonly counts = new Map<string, { count: number; tool: string }>();
  private lastProgressAt: number;
  private lastStateFingerprint: string | null = null;

  constructor(options: LoopDetectorOptions = {}) {
    this.repeatLimit = options.repeatLimit ?? 3;
    this.noProgressMs = options.noProgressMs ?? 120_000;
    if (this.repeatLimit < 2) throw new Error('repeatLimit must be at least 2');
    if (this.noProgressMs < 1000) throw new Error('noProgressMs must be at least 1000');
    this.now = options.now ?? (() => Date.now());
    this.lastProgressAt = this.now();
  }

  /**
   * Record a tool call. `stateFingerprint` should describe observable workspace
   * or run state; when it changes, progress happened and counters reset.
   */
  observe(observation: Observation, stateFingerprint: string): LoopVerdict {
    const now = this.now();
    if (this.lastStateFingerprint !== stateFingerprint) {
      this.lastStateFingerprint = stateFingerprint;
      this.lastProgressAt = now;
      this.counts.clear();
    }
    const fingerprint = fingerprintOf(observation);
    const entry = this.counts.get(fingerprint) ?? { count: 0, tool: observation.tool };
    entry.count += 1;
    this.counts.set(fingerprint, entry);
    if (entry.count >= this.repeatLimit) return { kind: 'repeat', tool: observation.tool, count: entry.count, fingerprint };
    const silentMs = now - this.lastProgressAt;
    if (silentMs >= this.noProgressMs) return { kind: 'no-progress', silentMs };
    return { kind: 'ok' };
  }

  /** Explicit progress signal (for example a successful patch or new file). */
  progress(stateFingerprint: string): void {
    this.lastStateFingerprint = stateFingerprint;
    this.lastProgressAt = this.now();
    this.counts.clear();
  }

  /** Time-based check for a run that is idle rather than looping. */
  checkIdle(): LoopVerdict {
    const silentMs = this.now() - this.lastProgressAt;
    return silentMs >= this.noProgressMs ? { kind: 'no-progress', silentMs } : { kind: 'ok' };
  }

  reset(): void { this.counts.clear(); this.lastProgressAt = this.now(); this.lastStateFingerprint = null; }
}

export function describeVerdict(verdict: LoopVerdict): string {
  if (verdict.kind === 'repeat') return `Loop detected: ${verdict.tool} called ${verdict.count} times with identical normalized arguments and no state change`;
  if (verdict.kind === 'no-progress') return `No progress for ${Math.round(verdict.silentMs / 1000)}s; pausing instead of consuming more budget`;
  return 'No loop detected';
}
