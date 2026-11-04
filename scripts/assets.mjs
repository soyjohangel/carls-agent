import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Non-TypeScript artifacts the running system needs.
 *
 * `tsc` only emits JavaScript. Anything the runtime reads from disk — SQL
 * migrations, JSON schemas, templates — must be copied explicitly, and a build
 * that forgets one produces a daemon that starts and then fails on a missing
 * table or file. This manifest is the single declaration of what must exist and
 * where; `copy-assets.mjs` copies it and `tests/unit/build-artifacts.test.ts`
 * fails when the build did not deliver it.
 *
 * A group copies EVERY matching file from `from` into `to`, so adding a new
 * migration needs no change here. Adding a new KIND of artifact does: declare it,
 * or `uncoveredAssets()` will report it and the test will fail.
 */
export const ASSET_MANIFEST = [
  {
    id: 'storage-migrations',
    from: 'packages/storage/migrations',
    to: 'packages/storage/dist/migrations',
    extensions: ['.sql'],
    fileMode: 0o600,
    dirMode: 0o700,
    // Database.migrate() resolves `new URL('../migrations/', import.meta.url)`.
    // From dist/database.js that is dist/migrations, NOT the source directory.
    consumer: 'daemon: Database.migrate() reads ../migrations/ relative to its own module'
  }
];

/**
 * Artifacts read from a fixed location outside any dist directory. They are not
 * copied, but they must exist and stay valid, so the build verifies them too.
 */
export const ROOT_RUNTIME_FILES = [
  {
    path: 'palette.json',
    consumer: 'CLI: loadPalette() resolves ../../../palette.json from apps/cli/dist/main.js',
    validate: 'json'
  },
  {
    path: 'packages/design/palette.schema.json',
    consumer: 'design: committed output of scripts/validate-design.mjs, consumed by design validation',
    validate: 'json'
  }
];

/** Directories that never hold shippable assets. */
const IGNORED = new Set(['src', 'dist', 'node_modules', 'coverage', '.turbo']);

function hash(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function listFiles(dir, extensions) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && extensions.some(extension => entry.name.endsWith(extension)))
    .map(entry => entry.name)
    .sort();
}

/** name -> sha256 for every matching file in a directory. */
export function inventory(dir, extensions) {
  const result = new Map();
  for (const name of listFiles(dir, extensions)) result.set(name, hash(readFileSync(join(dir, name))));
  return result;
}

/**
 * Pure comparison, so the guard itself can be tested without touching a real
 * build. `extra` is reported but is not by itself a failure: a stale extra file
 * in dist is a cleanliness problem, a missing or changed one is a correctness
 * problem.
 */
export function diffAssets(expected, actual) {
  const missing = [];
  const changed = [];
  const extra = [];
  for (const [name, digest] of expected) {
    if (!actual.has(name)) missing.push(name);
    else if (actual.get(name) !== digest) changed.push(name);
  }
  for (const name of actual.keys()) if (!expected.has(name)) extra.push(name);
  return { missing: missing.sort(), changed: changed.sort(), extra: extra.sort() };
}

/**
 * Assets present in the source tree that no manifest group and no root entry
 * claims. This is what catches "someone added a new kind of runtime file and
 * forgot the build".
 */
export function uncoveredAssets(repo) {
  const covered = new Set(ROOT_RUNTIME_FILES.map(entry => entry.path));
  for (const group of ASSET_MANIFEST) covered.add(group.from);
  const found = [];
  for (const parent of ['packages', 'apps']) {
    const base = join(repo, parent);
    if (!existsSync(base)) continue;
    for (const pkg of readdirSync(base, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const pkgDir = join(base, pkg.name);
      for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (IGNORED.has(entry.name)) continue;
          const rel = relative(repo, join(pkgDir, entry.name)).split('\\').join('/');
          if (covered.has(rel)) continue;
          // An undeclared directory full of non-TS files is a gap.
          const files = readdirSync(join(pkgDir, entry.name)).filter(name => !name.endsWith('.ts'));
          if (files.length > 0) found.push(`${rel}/ (${files.length} non-TS files)`);
          continue;
        }
        if (entry.name.endsWith('.ts') || entry.name === 'package.json' || entry.name.startsWith('tsconfig')) continue;
        const rel = relative(repo, join(pkgDir, entry.name)).split('\\').join('/');
        if (!covered.has(rel)) found.push(rel);
      }
    }
  }
  return found.sort();
}

/** Verify the built tree without modifying it. */
export function verifyAssets(repo) {
  const problems = [];
  const groups = [];
  for (const group of ASSET_MANIFEST) {
    const sourceDir = join(repo, group.from);
    const targetDir = join(repo, group.to);
    const expected = inventory(sourceDir, group.extensions);
    const actual = inventory(targetDir, group.extensions);
    if (expected.size === 0) problems.push(`${group.id}: source directory ${group.from} has no ${group.extensions.join('/')} files`);
    if (!existsSync(targetDir)) problems.push(`${group.id}: ${group.to} does not exist; the build did not copy it`);
    const diff = diffAssets(expected, actual);
    for (const name of diff.missing) problems.push(`${group.id}: missing from dist: ${name}`);
    for (const name of diff.changed) problems.push(`${group.id}: dist copy differs from source: ${name}`);
    groups.push({ id: group.id, expected: expected.size, actual: actual.size, ...diff });
  }
  const rootFiles = [];
  for (const entry of ROOT_RUNTIME_FILES) {
    const full = join(repo, entry.path);
    if (!existsSync(full) || !statSync(full).isFile()) {
      problems.push(`root artifact missing: ${entry.path}`);
      rootFiles.push({ path: entry.path, present: false });
      continue;
    }
    if (entry.validate === 'json') {
      try { JSON.parse(readFileSync(full, 'utf8')); }
      catch { problems.push(`root artifact is not valid JSON: ${entry.path}`); }
    }
    rootFiles.push({ path: entry.path, present: true });
  }
  const uncovered = uncoveredAssets(repo);
  for (const item of uncovered) problems.push(`non-TS asset is not declared in ASSET_MANIFEST or ROOT_RUNTIME_FILES: ${item}`);
  return { ok: problems.length === 0, problems, groups, rootFiles, uncovered };
}
