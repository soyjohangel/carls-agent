import { describe, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASSET_MANIFEST, ROOT_RUNTIME_FILES, diffAssets, inventory, verifyAssets, uncoveredAssets
} from '../../scripts/assets.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));

/**
 * `tsc` emits JavaScript only. Every non-TS artifact the runtime reads must be
 * copied by the build, and a build that forgets one yields a daemon that starts
 * and then fails on a missing table. These tests are the guard for that class of
 * defect: they inspect the REAL built tree, so they fail after a build that did
 * not deliver an artifact.
 */
describe('build delivers every non-TS runtime artifact', () => {
  test('the built tree contains every declared artifact, byte-identical to source', () => {
    const report = verifyAssets(repo);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.groups.length).toBeGreaterThan(0);
    for (const group of report.groups) {
      expect(group.expected).toBeGreaterThan(0);
      expect(group.actual).toBe(group.expected);
      expect(group.missing).toEqual([]);
      expect(group.changed).toEqual([]);
    }
  });

  test('every migration in source is present in dist with the same checksum', () => {
    const group = ASSET_MANIFEST.find(entry => entry.id === 'storage-migrations');
    expect(group).toBeDefined();
    if (!group) return;
    const source = inventory(join(repo, group.from), group.extensions);
    const built = inventory(join(repo, group.to), group.extensions);
    expect(source.size).toBeGreaterThan(0);
    expect([...built.keys()].sort()).toEqual([...source.keys()].sort());
    for (const [name, digest] of source) expect(built.get(name)).toBe(digest);
    // The newest migration is the one a stale build forgets; assert it explicitly.
    const newest = [...source.keys()].sort().at(-1);
    expect(newest).toBeDefined();
    expect(built.has(newest ?? '')).toBe(true);
  });

  test('the daemon prefers the migrations shipped next to the compiled module', () => {
    // `../migrations/` alone resolves to the SOURCE tree from both src and dist,
    // which made the dist copy dead weight and broke a dist-only install. Pin the
    // corrected resolution order: shipped first, source only as a dev fallback.
    const source = readFileSync(join(repo, 'packages/storage/src/database.ts'), 'utf8');
    expect(source).toContain("new URL('./migrations/', import.meta.url)");
    expect(source).toContain('for (const candidate of [shipped, source])');
    const group = ASSET_MANIFEST.find(entry => entry.id === 'storage-migrations');
    expect(group?.to).toBe('packages/storage/dist/migrations');
  });

  test('resolution from the built module lands inside dist', () => {
    const fromDist = new URL('./migrations/', 'file:///repo/packages/storage/dist/database.js').pathname;
    expect(fromDist).toBe('/repo/packages/storage/dist/migrations/');
    // The old expression collapsed both layouts onto the source directory.
    const oldFromDist = new URL('../migrations/', 'file:///repo/packages/storage/dist/database.js').pathname;
    expect(oldFromDist).toBe('/repo/packages/storage/migrations/');
  });

  test('declared root artifacts exist and parse', () => {
    expect(ROOT_RUNTIME_FILES.length).toBeGreaterThan(0);
    for (const entry of ROOT_RUNTIME_FILES) {
      const full = join(repo, entry.path);
      expect(() => readFileSync(full, 'utf8')).not.toThrow();
      if (entry.validate === 'json') expect(() => { JSON.parse(readFileSync(full, 'utf8')); }).not.toThrow();
    }
  });

  test('no non-TS asset in the source tree is left undeclared', () => {
    expect(uncoveredAssets(repo)).toEqual([]);
  });

  test('the build script copies assets, it is not tsc alone', () => {
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['build']).toContain('copy-assets.mjs');
    // The suite must also see a complete dist, or the guard below cannot run.
    expect(readFileSync(join(repo, 'scripts/run-tests.sh'), 'utf8')).toContain('copy-assets.mjs');
  });
});

/**
 * Negative controls. A guard that cannot fail is not a guard: these prove the
 * detector reports a missing, altered and undeclared artifact, using a throwaway
 * tree so the real build is never damaged.
 */
describe('the artifact guard actually detects a broken build', () => {
  test('a missing artifact is reported as missing', () => {
    const expected = new Map([['001_a.sql', 'aaa'], ['002_b.sql', 'bbb']]);
    const actual = new Map([['001_a.sql', 'aaa']]);
    const diff = diffAssets(expected, actual);
    expect(diff.missing).toEqual(['002_b.sql']);
    expect(diff.changed).toEqual([]);
  });

  test('an altered artifact is reported as changed, not silently accepted', () => {
    const diff = diffAssets(new Map([['001_a.sql', 'aaa']]), new Map([['001_a.sql', 'zzz']]));
    expect(diff.changed).toEqual(['001_a.sql']);
    expect(diff.missing).toEqual([]);
  });

  test('an empty dist reports every artifact missing', () => {
    const diff = diffAssets(new Map([['001_a.sql', 'aaa'], ['002_b.sql', 'bbb']]), new Map());
    expect(diff.missing).toEqual(['001_a.sql', '002_b.sql']);
  });

  test('verifyAssets fails on a tree whose dist was never populated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-assets-'));
    try {
      mkdirSync(join(dir, 'packages/storage/migrations'), { recursive: true });
      writeFileSync(join(dir, 'packages/storage/migrations/001_x.sql'), 'CREATE TABLE x(a);');
      writeFileSync(join(dir, 'palette.json'), '{}');
      mkdirSync(join(dir, 'packages/design'), { recursive: true });
      writeFileSync(join(dir, 'packages/design/palette.schema.json'), '{}');
      const report = verifyAssets(dir);
      expect(report.ok).toBe(false);
      expect(report.problems.join('\n')).toMatch(/does not exist|missing from dist/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('an undeclared non-TS asset is reported instead of ignored', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carls-assets-uncovered-'));
    try {
      mkdirSync(join(dir, 'packages/design'), { recursive: true });
      writeFileSync(join(dir, 'packages/design/SKILL.md'), '# skill');
      const uncovered = uncoveredAssets(dir);
      expect(uncovered).toContain('packages/design/SKILL.md');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('migrations copied to dist are readable and non-empty', () => {
    const group = ASSET_MANIFEST.find(entry => entry.id === 'storage-migrations');
    if (!group) throw new Error('manifest lost the migrations group');
    const dir = join(repo, group.to);
    const files = readdirSync(dir).filter(name => name.endsWith('.sql'));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) expect(readFileSync(join(dir, name), 'utf8').trim().length).toBeGreaterThan(0);
  });
});
