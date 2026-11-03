import { afterEach, expect, test } from 'vitest';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync, linkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { applyPatch, listScoped, preparePatch, readScoped, searchScoped } from '@carls/tools';
import { toolArgumentsSchema } from '@carls/contracts';
import { tempProject, type TempProject } from '../fixtures/helpers.js';
const projects: TempProject[] = [];
afterEach(() => { for (const p of projects.splice(0)) p.cleanup(); });
function project() { const p = tempProject(); projects.push(p); return p; }
const patchArgs = (path: string, hash: string, oldText: string, newText: string) => toolArgumentsSchema.parse({ tool: 'fs.patch', path, expectedHash: hash, oldText, newText }) as Extract<ReturnType<typeof toolArgumentsSchema.parse>, { tool: 'fs.patch' }>;
test('rejects traversal, absolute paths, symlinks, hardlinks and binary files', () => {
  const p = project();
  expect(() => readScoped(p.workspace, '../state/x')).toThrow();
  expect(() => readScoped(p.workspace, '/etc/passwd')).toThrow();
  symlinkSync(join(p.workspace, 'src/add.mjs'), join(p.workspace, 'link.mjs'));
  expect(() => readScoped(p.workspace, 'link.mjs')).toThrow();
  symlinkSync(join(p.workspace, 'src'), join(p.workspace, 'src-link'));
  expect(() => readScoped(p.workspace, 'src-link/add.mjs')).toThrow();
  linkSync(join(p.workspace, 'src/add.mjs'), join(p.workspace, 'hard.mjs'));
  expect(() => readScoped(p.workspace, 'hard.mjs')).toThrow();
  writeFileSync(join(p.workspace, 'bin'), Buffer.from([0, 1, 2]));
  expect(() => readScoped(p.workspace, 'bin')).toThrow();
  expect(() => readScoped(p.workspace, '.env')).toThrow();
});
test('listing and search do not expose hard-denied paths or follow symlinked directories', () => {
  const p = project();
  symlinkSync('/etc', join(p.workspace, 'etc-link'));
  const entries = listScoped(p.workspace, '.', 100);
  expect(entries.some(e => e.path === '.env')).toBe(false);
  expect(entries.find(e => e.path === 'etc-link')?.type).toBe('symlink');
  const matches = searchScoped(p.workspace, '.', 'passwd', 10);
  expect(matches).toHaveLength(0);
});
test('patch preserves mode, detects stale hash and ambiguous oldText, and leaves no temp file', () => {
  const p = project(); const path = 'src/add.mjs'; const file = readScoped(p.workspace, path);
  chmodSync(join(p.workspace, path), 0o755);
  const args = patchArgs(path, file.hash, 'return a - b;', 'return a + b;');
  const effects = preparePatch(p.workspace, args);
  applyPatch(p.workspace, args, effects);
  expect(readFileSync(join(p.workspace, path), 'utf8')).toContain('a + b');
  expect(readScoped(p.workspace, path).mode).toBe(0o755);
  expect(listScoped(p.workspace, 'src', 100).some(e => e.path.includes('.carls-patch-'))).toBe(false);
  expect(() => preparePatch(p.workspace, args)).toThrow('hash changed');
  writeFileSync(join(p.workspace, 'dup.txt'), 'x x');
  const dupHash = readScoped(p.workspace, 'dup.txt').hash;
  expect(() => preparePatch(p.workspace, patchArgs('dup.txt', dupHash, 'x', 'y'))).toThrow('exactly once');
});
test('external edit between proposal and apply is refused', () => {
  const p = project(); const path = 'src/add.mjs'; const file = readScoped(p.workspace, path);
  const args = patchArgs(path, file.hash, 'return a - b;', 'return a + b;');
  const effects = preparePatch(p.workspace, args);
  writeFileSync(join(p.workspace, path), 'human edit\n');
  expect(() => applyPatch(p.workspace, args, effects)).toThrow('Concurrent change');
  expect(readFileSync(join(p.workspace, path), 'utf8')).toBe('human edit\n');
});
test('parent directory creation is intentionally unsupported', () => {
  const p = project(); mkdirSync(join(p.workspace, 'empty'));
  expect(() => readScoped(p.workspace, 'empty/missing/file')).toThrow();
});
