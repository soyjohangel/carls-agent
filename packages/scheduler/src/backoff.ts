// Retry classification and backoff. Pure functions so they can be tested with a
// simulated clock and a deterministic RNG.

export type FailureClass = 'transient' | 'permanent' | 'ambiguous';

export interface FailureInfo { status?: number; code?: string; message?: string; effectClass?: 'read' | 'idempotent-write' | 'file-edit' | 'shell' | 'external'; retryAfterMs?: number | null }

/**
 * Classification rules:
 * - network errors, 429 and 5xx are transient;
 * - invalid arguments and policy denials are permanent;
 * - an unknown external effect is ambiguous and must block for review.
 */
export function classifyFailure(info: FailureInfo): FailureClass {
  if (info.effectClass === 'external') return 'ambiguous';
  const code = (info.code ?? '').toUpperCase();
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ENOTFOUND', 'UND_ERR_SOCKET'].includes(code)) return 'transient';
  if (info.status !== undefined) {
    if (info.status === 408 || info.status === 429) return 'transient';
    if (info.status >= 500 && info.status <= 599) return 'transient';
    if (info.status >= 400 && info.status <= 499) return 'permanent';
  }
  const message = (info.message ?? '').toLowerCase();
  if (message.includes('policy') || message.includes('denied') || message.includes('invalid argument') || message.includes('validation failed')) return 'permanent';
  if (message.includes('timeout') || message.includes('network') || message.includes('socket hang up')) return 'transient';
  // Unknown failures are not assumed retryable: they need a human.
  return 'ambiguous';
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** Full jitter by default: uniform in [0, computed delay]. */
  jitter?: 'full' | 'equal' | 'none';
  random?: () => number;
  maxRetryAfterMs?: number;
}

export interface BackoffResult { delayMs: number; cappedByRetryAfter: boolean; rawDelayMs: number }

/**
 * Exponential backoff with jitter. `attempt` is 1-based.
 * A provider Retry-After is respected as a floor, bounded by maxRetryAfterMs so
 * a hostile or buggy header cannot park a worker indefinitely.
 */
export function backoffDelay(attempt: number, options: BackoffOptions = {}, retryAfterMs?: number | null): BackoffResult {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error('attempt must be a positive integer');
  const baseMs = options.baseMs ?? 500;
  const maxMs = options.maxMs ?? 60_000;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 300_000;
  const random = options.random ?? Math.random;
  const exponential = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const jitter = options.jitter ?? 'full';
  const sample = Math.min(1, Math.max(0, random()));
  let delay = jitter === 'none' ? exponential : jitter === 'equal' ? exponential / 2 + (exponential / 2) * sample : exponential * sample;
  const rawDelayMs = Math.round(delay);
  let cappedByRetryAfter = false;
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const floor = Math.min(retryAfterMs, maxRetryAfterMs);
    if (floor > delay) { delay = floor; cappedByRetryAfter = true; }
  }
  return { delayMs: Math.round(Math.min(delay, Math.max(maxMs, cappedByRetryAfter ? maxRetryAfterMs : maxMs))), cappedByRetryAfter, rawDelayMs };
}

/** Parse Retry-After as either delta-seconds or an HTTP date. */
export function parseRetryAfter(header: string | undefined, now = Date.now()): number | null {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}
