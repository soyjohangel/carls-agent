export interface HostMetrics {
  loadPerCpu: number;
  availableMiB: number;
  cpus: number;
  totalMiB: number;
}
export interface IdleVerdict {
  idle: boolean;
  reasons: string[];
  metrics: HostMetrics;
  limits: { maxLoadPerCpu: number; minAvailableMiB: number };
}
export interface Distribution {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  min: number | null;
}
export interface StallWindow { fromS: number; toS: number; durationS: number }
export interface SoakVerdict {
  measurementValidity: 'VALID' | 'INVALID';
  outcome: 'PASS' | 'FAIL';
  validity: 'VALID' | 'INVALID';
  invalidReasons: string[];
  stall: {
    thresholdS: number;
    maxStallFraction: number;
    maxSingleStallS: number;
    expectedIntervalS: number;
    count: number;
    stalledSeconds: number;
    stallFraction: number;
    medianGapS: number | null;
    largestSingleStallS: number;
    windows: StallWindow[];
    largestGaps: { dt: number; from: number; to: number }[];
    intervalDistributionS: Distribution;
  };
}
export const LOCK_PATH: string;
export const DEFAULT_IDLE_LIMITS: { maxLoadPerCpu: number; minAvailableMiB: number };
export function hostMetrics(): HostMetrics;
export function readLock(): { name: string; pid: number; startedAt: string } | null;
export function acquireGateLock(name: string, options?: { waitMs?: number; pollMs?: number }): () => void;
export function checkHostIdle(limits?: { maxLoadPerCpu?: number; minAvailableMiB?: number }): IdleVerdict;
export function percentile(values: number[], fraction: number): number | null;
export function distribution(values: number[]): Distribution;
export function classifySoak(input: {
  durationS: number;
  samples: { elapsedS: number }[];
  failures: number;
  stallThresholdS?: number;
  maxStallFraction?: number;
  maxSingleStallS?: number;
  expectedIntervalS?: number;
  precondition?: { idle: boolean; reasons?: string[] };
}): SoakVerdict;
