import { defineConfig } from 'vitest/config';
// Live-provider acceptance. Runs ONLY the tests under tests/live/.
// Without credentials these tests are reported as skipped, never as passed.
export default defineConfig({
  test: {
    include: ['tests/live/**/*.live.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 120_000,
    maxWorkers: 1,
    fileParallelism: false
  }
});
