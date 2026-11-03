import { constants as fsConstants, openSync, closeSync, readSync, fstatSync, writeSync, fsyncSync, renameSync, unlinkSync, readdirSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { createPatch } from 'diff';
import { relativePathSchema, type ToolArguments } from '@carls/contracts';
import { digest } from '@carls/storage';
import { isHardDenied } from '@carls/policy';

const DIR_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
const READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const MAX_FILE_BYTES = 1_048_576;
export interface FileSnapshot { content: string; hash: string; mode: number }
export interface PatchEffects { path: string; beforeHash: string; afterHash: string; diff: string }
function parts(path: string): string[] {
  relativePathSchema.parse(path);
  if (isHardDenied(path)) throw new Error('Sensitive path is outside file-tool scope');
  return posix.normalize(path).split('/').filter(p => p !== '.' && p !== '');
}
function fdPath(fd: number, name?: string): string { return `/proc/self/fd/${fd}${name === undefined ? '' : `/${name}`}`; }
function withDir<T>(root: string, path: string, action: (fd: number, name: string) => T): T {
  if (process.platform !== 'linux') throw new Error('Phase 1 file tools require Linux procfs directory descriptors');
  const stack: number[] = [openSync(root, DIR_FLAGS)];
  try {
    const segments = parts(path);
    const name = segments.pop() ?? '.';
    for (const segment of segments) stack.push(openSync(fdPath(stack.at(-1)!, segment), DIR_FLAGS));
    return action(stack.at(-1)!, name);
  } finally { for (const fd of stack.reverse()) closeSync(fd); }
}
function scopedStat(root: string, path: string) {
  return withDir(root, path, (dir, name) => {
    const fd = openSync(fdPath(dir, name), DIR_FLAGS & ~fsConstants.O_DIRECTORY | fsConstants.O_NONBLOCK);
    try { return fstatSync(fd); } finally { closeSync(fd); }
  });
}
export function readScoped(root: string, path: string): FileSnapshot {
  return withDir(root, path, (dir, name) => {
    const fd = openSync(fdPath(dir, name), READ_FLAGS);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Only regular, non-hardlinked files are readable');
      if (stat.size > MAX_FILE_BYTES) throw new Error('File exceeds 1 MiB phase-1 read limit');
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let size = 0;
      while (size < buffer.length) { const count = readSync(fd, buffer, size, buffer.length - size, null); if (count === 0) break; size += count; }
      if (size > MAX_FILE_BYTES) throw new Error('File grew beyond read limit');
      const content = buffer.subarray(0, size);
      if (content.includes(0)) throw new Error('Binary file is not supported by text reader');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
      return { content: text, hash: digest(text), mode: stat.mode & 0o777 };
    } finally { closeSync(fd); }
  });
}
export function listScoped(root: string, path: string, limit: number): { path: string; type: 'file' | 'directory' | 'symlink' | 'other'; bytes: number }[] {
  return withDir(root, path, (dir, name) => {
    const target = name === '.' ? fdPath(dir) : fdPath(dir, name);
    const fd = name === '.' ? null : openSync(target, DIR_FLAGS);
    try {
      const entries = readdirSync(fd === null ? target : fdPath(fd), { withFileTypes: true });
      const base = path === '.' ? '' : posix.normalize(path);
      return entries.slice(0, limit).map((entry): { path: string; type: 'file' | 'directory' | 'symlink' | 'other'; bytes: number } => {
        const relative = posix.join(base, entry.name);
        const stat = lstatSync(fdPath(fd ?? dir, entry.name));
        return { path: relative, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other', bytes: stat.size };
      }).filter(entry => !isHardDenied(entry.path));
    } finally { if (fd !== null) closeSync(fd); }
  });
}
export function searchScoped(root: string, path: string, query: string, limit: number): { path: string; line: number; text: string }[] {
  const results: { path: string; line: number; text: string }[] = [];
  let visited = 0;
  const walk = (relative: string): void => {
    if (visited++ > 2000 || results.length >= limit) return;
    for (const entry of listScoped(root, relative, 500)) {
      if (results.length >= limit || visited++ > 2000) break;
      if (entry.type === 'directory' && !['node_modules', 'dist', '.git'].includes(entry.path)) walk(entry.path);
      else if (entry.type === 'file' && entry.bytes <= MAX_FILE_BYTES) {
        let snapshot: FileSnapshot;
        try { snapshot = readScoped(root, entry.path); } catch { continue; }
        const lines = snapshot.content.split('\n');
        for (let i = 0; i < lines.length && results.length < limit; i++) if (lines[i]!.includes(query)) results.push({ path: entry.path, line: i + 1, text: lines[i]!.slice(0, 500) });
      }
    }
  };
  const normalized = posix.normalize(path);
  const stat = scopedStat(root, normalized);
  if (stat.isFile()) {
    const snapshot = readScoped(root, path);
    snapshot.content.split('\n').forEach((text, i) => { if (text.includes(query) && results.length < limit) results.push({ path, line: i + 1, text: text.slice(0, 500) }); });
  } else walk(path);
  return results;
}
export function preparePatch(root: string, args: Extract<ToolArguments, { tool: 'fs.patch' }>): PatchEffects {
  const before = readScoped(root, args.path);
  if (before.hash !== args.expectedHash) throw new Error('Patch precondition failed: file hash changed');
  const first = before.content.indexOf(args.oldText);
  if (first < 0 || before.content.indexOf(args.oldText, first + args.oldText.length) >= 0) throw new Error('Patch oldText must occur exactly once');
  if (args.oldText === args.newText) throw new Error('Patch does not change content');
  const after = before.content.slice(0, first) + args.newText + before.content.slice(first + args.oldText.length);
  if (Buffer.byteLength(after) > MAX_FILE_BYTES) throw new Error('Patched file exceeds 1 MiB');
  return { path: args.path, beforeHash: before.hash, afterHash: digest(after), diff: createPatch(args.path, before.content, after, 'before', 'after') };
}
export function applyPatch(root: string, args: Extract<ToolArguments, { tool: 'fs.patch' }>, expected: PatchEffects, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  withDir(root, args.path, (dir, name) => {
    const before = readScoped(root, args.path);
    if (before.hash !== expected.beforeHash || before.hash !== args.expectedHash) throw new Error('Concurrent change detected before patch');
    const after = preparePatch(root, args);
    if (after.afterHash !== expected.afterHash) throw new Error('Patch changed after approval');
    const temp = `.carls-patch-${randomUUID()}.tmp`;
    const fd = openSync(fdPath(dir, temp), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, before.mode);
    try {
      let offset = 0; const bytes = Buffer.from(bufferAfter(before.content, args));
      while (offset < bytes.length) { const written = writeSync(fd, bytes, offset, bytes.length - offset, null); if (!written) throw new Error('Short patch write'); offset += written; }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try {
      signal?.throwIfAborted();
      const latest = readScoped(root, args.path);
      if (latest.hash !== expected.beforeHash || latest.mode !== before.mode) throw new Error('Concurrent change detected; refusing overwrite');
      renameSync(fdPath(dir, temp), fdPath(dir, name));
      fsyncSync(dir);
      const verified = readScoped(root, args.path);
      if (verified.hash !== expected.afterHash) throw new Error('Post-patch verification failed');
    } catch (error) { try { unlinkSync(fdPath(dir, temp)); } catch { /* may already have been renamed */ } throw error; }
  });
}
function bufferAfter(content: string, args: Extract<ToolArguments, { tool: 'fs.patch' }>): string { const at = content.indexOf(args.oldText); return content.slice(0, at) + args.newText + content.slice(at + args.oldText.length); }
export function fingerprintPaths(root: string, paths: string[]): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const path of new Set(paths)) { try { result[path] = readScoped(root, path).hash; } catch { result[path] = null; } }
  return result;
}
