#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { acquireGateLock } from './lib/gate-lock.mjs';

// Runs a heavy gate under the exclusive host lock so it can never overlap a
// soak. Re-entrant: a gate that spawns another gate passes the lock down through
// CARLS_GATE_LOCK_HELD instead of deadlocking against itself.
//
// Usage: node scripts/with-gate-lock.mjs <name> -- <command> [args...]

const argv = process.argv.slice(2);
const separator = argv.indexOf('--');
if (separator === -1 || separator === 0) {
  process.stderr.write('usage: with-gate-lock.mjs <name> -- <command> [args...]\n');
  process.exit(2);
}
const name = argv.slice(0, separator).join(' ');
const [command, ...args] = argv.slice(separator + 1);
if (!command) { process.stderr.write('no command given\n'); process.exit(2); }

let release = () => {};
const alreadyHeld = process.env.CARLS_GATE_LOCK_HELD === '1';
if (!alreadyHeld) {
  try {
    release = acquireGateLock(name, { waitMs: Number(process.env.CARLS_GATE_LOCK_WAIT_MS ?? 0) });
  } catch (error) {
    process.stderr.write(`[gate-lock] ${error.message}\n`);
    process.exit(3);
  }
}

const child = spawn(command, args, {
  stdio: 'inherit',
  env: { ...process.env, CARLS_GATE_LOCK_HELD: '1', CARLS_GATE_LOCK_OWNER: name }
});

const forward = signal => { try { child.kill(signal); } catch { /* already gone */ } };
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));

child.on('exit', (code, signal) => {
  release();
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
child.on('error', error => { release(); process.stderr.write(`[gate-lock] ${error.message}\n`); process.exit(2); });
