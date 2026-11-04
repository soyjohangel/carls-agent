import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import * as fsModule from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ValidationConfig } from '@carls/contracts';
import { isHardDenied, isSensitiveConfig, sha256 } from '@carls/policy';
export interface SandboxOutput { stream: 'stdout' | 'stderr'; text: string; truncated: boolean }
export interface SandboxResult { exitCode: number | null; signal: string | null; timedOut: boolean; cancelled: boolean; outputTruncated: boolean; stdout: string; stderr: string; durationMs: number; pid: number | null; isolation: 'linux-bubblewrap'; command: { executable: string; argv: string[] }; limits: ValidationConfig; totalOutputBytes: number; spool: { path: string; bytes: number; truncated: boolean } | null }
/** Full output is spooled to disk with a hard cap; the context buffer stays bounded. */
export interface SpoolOptions { path: string; maxBytes: number }
export interface SandboxBackend { readonly kind: 'linux-bubblewrap'; probe(): { available: boolean; version: string; network: 'disabled'; uid: number }; run(workspace: string, config: ValidationConfig, signal: AbortSignal, output: (chunk: SandboxOutput) => void, started: (pid: number) => void, spool?: SpoolOptions): Promise<SandboxResult> }
const capabilityCache = new Map<string, string | null>();
const within = (root: string, child: string): boolean => { const rel = relative(root, child); return rel === '' || !rel.startsWith('..') && !isAbsolute(rel); };
export class BubblewrapBackend implements SandboxBackend {
  readonly kind = 'linux-bubblewrap' as const;
  constructor(readonly bwrap = '/usr/bin/bwrap', readonly prlimit = '/usr/bin/prlimit', readonly runtimeRoot = dirname(dirname(process.execPath))) {}
  probe(): { available: boolean; version: string; network: 'disabled'; uid: number } {
    if (process.platform !== 'linux' || process.getuid?.() === 0) throw new Error('Sandbox requires Linux and a non-root engine UID');
    if (!existsSync(this.bwrap) || !existsSync(this.prlimit)) throw new Error('Sandbox unavailable: install bubblewrap and util-linux prlimit; no host fallback');
    const version = execFileSync(this.bwrap, ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
    // A version string is NOT proof of isolation. Some hosts (nested VMs,
    // restricted containers) ship bwrap but forbid mounting /proc inside a user
    // namespace, so every real run would fail. Verify by ACTUALLY constructing
    // the namespace once, and refuse to claim availability otherwise.
    this.assertCapability();
    return { available: true, version, network: 'disabled', uid: process.getuid!() };
  }
  /** Cached, real namespace construction. Throws with the kernel's own reason. */
  private assertCapability(): void {
    const key = `${this.bwrap}:${process.getuid!()}`;
    const cached = capabilityCache.get(key);
    if (cached !== undefined) { if (cached !== null) throw new Error(cached); return; }
    try {
      execFileSync(this.bwrap, ['--unshare-all', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/true'], { timeout: 8000, stdio: ['ignore', 'ignore', 'pipe'] });
      capabilityCache.set(key, null);
    } catch (error) {
      const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim() ?? '';
      const reason = `Sandbox unavailable: bubblewrap cannot construct a namespace on this host${stderr ? ` (${stderr.split('\n')[0]})` : ''}. No host fallback is permitted.`;
      capabilityCache.set(key, reason);
      throw new Error(reason);
    }
  }
  fingerprint(workspace: string, config: ValidationConfig): string { return sha256(JSON.stringify({ workspace: realpathSync(workspace), config, backend: this.probe(), runtimeRoot: this.runtimeRoot })); }
  args(workspace: string, config: ValidationConfig): string[] {
    const root = realpathSync(workspace);
    const runtime = realpathSync(this.runtimeRoot);
    const executable = realpathSync(config.executable);
    if ([root, runtime].some(p => p === '/' || p === dirname(p))) throw new Error('Workspace/runtime root too broad');
    if (within(root, executable)) throw new Error('Validation executable must be operator-owned outside workspace');
    if (within(root, runtime) || within(runtime, root)) throw new Error('Runtime and workspace must be disjoint');
    const allowedRoots = [ '/usr', runtime, ...config.runtimeRoots.map(p => realpathSync(p)) ];
    if (!allowedRoots.some(p => within(p, executable))) throw new Error('Executable is outside declared read-only runtime roots');
    for (const extra of config.runtimeRoots) { const real = realpathSync(extra); if (real === '/' || within(root, real) || within(real, root) || real === (process.env.HOME ?? '/nonexistent-home') || within(real, process.env.HOME ?? '/nonexistent-home') || ['/', '/etc', '/root', '/run', '/var', '/tmp', '/home', '/Users'].includes(real) || /\/(?:\.ssh|\.aws|\.gnupg|\.config|\.netrc)(?:\/|$)/.test(real)) throw new Error('Unsafe additional runtime root'); }
    const uid = process.getuid!(); const gid = process.getgid!();
    const args = ['--unshare-all', '--uid', String(uid), '--gid', String(gid), '--hostname', 'carls-validation', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--ro-bind', runtime, runtime, '--proc', '/proc', '--dev', '/dev', '--size', '16777216', '--tmpfs', '/tmp', '--overlay-src', root, '--tmp-overlay', '/work', '--chdir', '/work'];
    for (const extra of config.runtimeRoots) { const real = realpathSync(extra); if (real !== '/usr' && !within(runtime, real)) args.push('--ro-bind', real, real); }
    const protection = new Set<string>(); let visited = 0;
    const walk = (dir: string, prefix: string, depth: number): void => {
      if (depth > 32 || visited > 10_000 || protection.size > 1024) throw new Error('Workspace exceeds safe secret-masking scan limits; validation refused');
      // The workspace is the only writable mount. Mask credentials and VCS internals
      // rather than relying on a command regex. Sensitive config is read-only.
      const { readdirSync } = fsModule;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (++visited > 10_000) throw new Error('Workspace exceeds safe secret-masking scan limits; validation refused');
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) continue;
        if (isHardDenied(rel)) { if (entry.isDirectory()) args.push('--size', '1048576', '--tmpfs', `/work/${rel}`); else args.push('--ro-bind', '/dev/null', `/work/${rel}`); protection.add(rel); }
        else if (isSensitiveConfig(rel) && entry.isFile()) args.push('--ro-bind', `${root}/${rel}`, `/work/${rel}`);
        else if (entry.isDirectory()) walk(`${dir}/${entry.name}`, rel, depth + 1);
      }
    };
    walk(root, '', 0);
    args.push('--', this.prlimit, `--cpu=${config.cpuSeconds}`, `--as=${config.addressSpaceMb * 1024 * 1024}`, '--fsize=8388608', '--nofile=256', `--nproc=${config.maxProcesses}`, executable, ...config.argv);
    return args;
  }
  async run(workspace: string, config: ValidationConfig, signal: AbortSignal, output: (chunk: SandboxOutput) => void, started: (pid: number) => void, spool?: SpoolOptions): Promise<SandboxResult> {
    this.probe();
    const args = this.args(workspace, config);
    const start = performance.now();
    return new Promise<SandboxResult>((resolvePromise, reject) => {
      const child = spawn(this.bwrap, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: `${dirname(config.executable)}:/usr/bin:/bin`, HOME: '/tmp', LANG: 'C.UTF-8', NO_COLOR: '1', CI: '1' } });
      let timedOut = false, cancelled = false, outputTruncated = false, settled = false, killTimer: NodeJS.Timeout | undefined;
      let stdout = '', stderr = ''; let bytes = 0; let executionError: Error | undefined;
      let spooledBytes = 0; let spoolTruncated = false; let spoolFd: number | null = null;
      if (spool) { const { openSync, mkdirSync } = fsModule; mkdirSync(dirname(spool.path), { recursive: true }); spoolFd = openSync(spool.path, 'w', 0o600); }
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      const kill = (): void => { if (killTimer) return; if (child.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ } } killTimer = setTimeout(() => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } }, 500); };
      const abort = (): void => { cancelled = true; kill(); };
      const timer = setTimeout(() => { timedOut = true; kill(); }, config.timeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      if (child.pid) started(child.pid);
      const collect = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
        if (spoolFd !== null && spool) {
          const room = Math.max(0, spool.maxBytes - spooledBytes);
          if (room > 0) { const slice = chunk.subarray(0, room); fsModule.writeSync(spoolFd, slice); spooledBytes += slice.length; }
          if (chunk.length > room) spoolTruncated = true;
        }
        const remaining = Math.max(0, config.maxOutputBytes - bytes);
        const text = decoders[stream].write(chunk.subarray(0, remaining));
        bytes += chunk.length;
        if (bytes > config.maxOutputBytes) {
          outputTruncated = true;
          // With a spool configured the full output is preserved on disk, so a
          // context overflow must NOT kill the process. Only exhausting the
          // disk spool is fatal. Without a spool there is nowhere to put the
          // rest, so the process is stopped.
          if (!spool || spoolTruncated) kill();
        }
        if (stream === 'stdout') stdout += text; else stderr += text;
        if (text) { try { output({ stream, text, truncated: outputTruncated }); } catch (error) { executionError = error instanceof Error ? error : new Error('Output consumer failed'); kill(); } }
      };
      child.stdout.on('data', (chunk: Buffer) => collect('stdout', chunk));
      child.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk));
      const finish = (error?: Error, code: number | null = null, termination: string | null = null): void => {
        if (settled) return; settled = true;
        clearTimeout(timer); if (killTimer) clearTimeout(killTimer);
        if (spoolFd !== null) { try { fsModule.closeSync(spoolFd); } catch { /* already closed */ } spoolFd = null; }
        signal.removeEventListener('abort', abort);
        stdout += decoders.stdout.end(); stderr += decoders.stderr.end();
        if ((error ?? executionError) && !cancelled && !timedOut && !outputTruncated) { reject(error ?? executionError ?? new Error('Sandbox execution failed')); return; }
        resolvePromise({ exitCode: code, signal: termination, timedOut, cancelled, outputTruncated, stdout, stderr, durationMs: performance.now() - start, pid: child.pid ?? null, isolation: this.kind, command: { executable: config.executable, argv: config.argv }, limits: config, totalOutputBytes: bytes, spool: spool ? { path: spool.path, bytes: spooledBytes, truncated: spoolTruncated } : null });
      };
      child.once('error', error => finish(error));
      child.once('close', (code, termination) => finish(undefined, code, termination));
    });
  }
}
export function validationDigest(workspace: string, config: ValidationConfig): string {
  const executable = realpathSync(config.executable);
  if (!statSync(executable).isFile()) throw new Error('Validation executable is not a regular file');
  const hash = createHash('sha256'); const fd = fsModule.openSync(executable, 'r');
  try { const buffer = Buffer.allocUnsafe(1_048_576); let count: number; while ((count = fsModule.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count)); } finally { fsModule.closeSync(fd); }
  return sha256(JSON.stringify({ workspace: realpathSync(workspace), executable, executableHash: hash.digest('hex'), config }));
}
export function safeRuntimeRoot(): string { return resolve(dirname(dirname(process.execPath))); }
export const pathIsInside = (root: string, child: string): boolean => within(resolve(root), resolve(child)) && resolve(root) !== sep;
