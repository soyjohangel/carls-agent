import { describe, expect, test } from 'vitest';
import { classifySoak, distribution, percentile } from '../../scripts/lib/gate-lock.mjs';

/**
 * The soak's verdict is only trustworthy if the classifier is. These tests pin
 * the PRE-REGISTERED criteria in docs/evidence/soak-validity-criteria.md so a
 * later edit that quietly relaxes them fails here instead of producing a
 * convenient VALID.
 */
function steady(count: number, step = 5): { elapsedS: number }[] {
  return Array.from({ length: count }, (_, index) => ({ elapsedS: index * step }));
}

describe('percentiles are reported with a sample size', () => {
  test('nearest-rank percentiles on a known series', () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(percentile(values, 0.5)).toBe(50);
    expect(percentile(values, 0.95)).toBe(95);
    expect(percentile(values, 0.99)).toBe(99);
  });

  test('a distribution always carries n, and an empty one is null rather than zero', () => {
    const empty = distribution([]);
    expect(empty.n).toBe(0);
    expect(empty.p50).toBeNull();
    expect(empty.max).toBeNull();
    const one = distribution([42]);
    expect(one.n).toBe(1);
    expect(one.p50).toBe(42);
    expect(one.max).toBe(42);
  });

  test('non-finite readings are excluded, not averaged in', () => {
    const result = distribution([10, Number.NaN, 20, -1]);
    expect(result.n).toBe(3);
    expect(result.max).toBe(20);
  });
});

describe('soak validity criteria are enforced as pre-registered', () => {
  test('a steady two-hour run with no failures is VALID', () => {
    const verdict = classifySoak({ durationS: 7200, samples: steady(1441), failures: 0, precondition: { idle: true } });
    expect(verdict.measurementValidity).toBe('VALID');
    expect(verdict.outcome).toBe('PASS');
    expect(verdict.validity).toBe('VALID');
    expect(verdict.stall.count).toBe(0);
    expect(verdict.stall.intervalDistributionS.p50).toBe(5);
  });

  test('the pre-registered limits are the defaults', () => {
    const verdict = classifySoak({ durationS: 7200, samples: steady(1441), failures: 0 });
    expect(verdict.stall.thresholdS).toBe(60);
    expect(verdict.stall.maxStallFraction).toBe(0.05);
    expect(verdict.stall.maxSingleStallS).toBe(120);
    expect(verdict.stall.expectedIntervalS).toBe(5);
  });

  test('exceeding the stalled fraction invalidates the measurement', () => {
    // 6 gaps of ~400s over 7200s is far above 5%.
    const samples = [0, 400, 800, 1200, 1600, 2000, 2400, 7200].map(elapsedS => ({ elapsedS }));
    const verdict = classifySoak({ durationS: 7200, samples, failures: 0, precondition: { idle: true } });
    expect(verdict.measurementValidity).toBe('INVALID');
    expect(verdict.invalidReasons.join(' ')).toMatch(/above the 5% validity threshold/);
  });

  test('a single long stall invalidates even when the total fraction is small', () => {
    // One 200s gap in 7200s is only ~2.7% of the run: under the fraction limit,
    // but over the single-stall limit. It must still be INVALID.
    const samples = [...steady(1401), { elapsedS: 7200 }];
    const verdict = classifySoak({ durationS: 7200, samples, failures: 0, precondition: { idle: true } });
    expect(verdict.stall.stallFraction).toBeLessThan(0.05);
    expect(verdict.measurementValidity).toBe('INVALID');
    expect(verdict.invalidReasons.join(' ')).toMatch(/single stall of \d+s exceeds the 120s maximum/);
  });

  test('every stall is reported with its temporal window', () => {
    const samples = [{ elapsedS: 0 }, { elapsedS: 5 }, { elapsedS: 300 }, { elapsedS: 305 }, { elapsedS: 900 }];
    const verdict = classifySoak({ durationS: 900, samples, failures: 0 });
    expect(verdict.stall.windows).toEqual([
      { fromS: 5, toS: 300, durationS: 295 },
      { fromS: 305, toS: 900, durationS: 595 }
    ]);
    expect(verdict.stall.largestSingleStallS).toBe(595);
  });

  test('a busy host at start invalidates the measurement', () => {
    const verdict = classifySoak({ durationS: 7200, samples: steady(1441), failures: 0, precondition: { idle: false, reasons: ['load too high'] } });
    expect(verdict.measurementValidity).toBe('INVALID');
    expect(verdict.invalidReasons.join(' ')).toMatch(/host was not idle/);
  });

  test('fewer than two samples gives no interval evidence', () => {
    const verdict = classifySoak({ durationS: 7200, samples: [{ elapsedS: 0 }], failures: 0 });
    expect(verdict.measurementValidity).toBe('INVALID');
    expect(verdict.invalidReasons.join(' ')).toMatch(/fewer than two samples/);
  });

  test('iteration failures make the outcome FAIL even when the measurement is valid', () => {
    const verdict = classifySoak({ durationS: 7200, samples: steady(1441), failures: 3, precondition: { idle: true } });
    expect(verdict.measurementValidity).toBe('VALID');
    expect(verdict.outcome).toBe('FAIL');
    expect(verdict.validity).toBe('INVALID');
  });
});
