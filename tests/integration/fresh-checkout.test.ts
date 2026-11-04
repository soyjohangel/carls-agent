import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Regression for the defect found in Phase 1 closure: lint/typecheck/test used to
// run before the TypeScript project references were emitted, so they only passed
// when a previous build had left dist/ behind. Each gate must work in isolation
// on a tree with no dist/ and no *.tsbuildinfo.
//
// This test copies the working tree (excluding build output and dependencies),
// installs from the lockfile, then deletes build output before EACH gate.
// The inner `pnpm test` run skips this file via CARLS_FRESH_CHECKOUT_CHILD to
// avoid unbounded recursion; that skip is expected and reported as skipped.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const isChild = process.env.CARLS_FRESH_CHECKOUT_CHILD === '1';
const excluded = new Set(['node_modules', 'dist', '.git', 'coverage', 'verification-output', '.carls']);

function copySources(destination: string): void {
  cpSync(repoRoot, destination, {
    recursive: true,
    filter: source => {
      const relative = source.slice(repoRoot.length).replace(/^\/+/, '');
      if (relative === '') return true;
      return !relative.split('/').some(part => excluded.has(part)) && !relative.endsWith('.tsbuildinfo');
    }
  });
}

function removeBuildOutput(root: string): void {
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name === 'dist') rmSync(path, { recursive: true, force: true }); else visit(path); }
      else if (entry.name.endsWith('.tsbuildinfo')) rmSync(path, { force: true });
    }
  };
  visit(root);
}

function hasBuildOutput(root: string): boolean {
  let found = false;
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name === 'dist') found = true; else visit(path); }
      else if (entry.name.endsWith('.tsbuildinfo')) found = true;
    }
  };
  visit(root);
  return found;
}

describe.skipIf(isChild)('fresh checkout gates work in isolation', () => {
  it('lint, typecheck and test each pass with no dist/ or *.tsbuildinfo present', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'carls-fresh-')), 'repo');
    const env = { ...process.env, CARLS_FRESH_CHECKOUT_CHILD: '1', NO_COLOR: '1' };
    const run = (args: string[]): string => execFileSync('pnpm', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    try {
      copySources(root);
      expect(existsSync(join(root, 'package.json'))).toBe(true);
      // The secret-hygiene suite inspects the git index; give the copy a real one
      // so that suite genuinely runs here instead of silently finding nothing.
      execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: root });
      execFileSync('git', ['add', '-A'], { cwd: root });
      removeBuildOutput(root);
      expect(hasBuildOutput(root)).toBe(false);
      run(['install', '--frozen-lockfile', '--prefer-offline']);
      removeBuildOutput(root);
      expect(hasBuildOutput(root)).toBe(false);

      // execFileSync throws on a non-zero exit, so reaching the assertions below
      // means the gate passed. We additionally require that the gate emitted the
      // project references itself, proving it did not rely on a previous build.
      for (const gate of ['lint', 'typecheck', 'test'] as const) {
        removeBuildOutput(root);
        expect(hasBuildOutput(root), `precondition for ${gate}`).toBe(false);
        run([gate]);
        expect(existsSync(join(root, 'packages/contracts/dist/index.d.ts')), `${gate} must emit project references from a clean tree`).toBe(true);
      }
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; message: string };
      throw new Error(`Isolated gate failed:\n${failure.stdout ?? ''}\n${failure.stderr ?? ''}\n${failure.message}`);
    } finally {
      rmSync(join(root, '..'), { recursive: true, force: true });
    }
  }, 900_000);
});
