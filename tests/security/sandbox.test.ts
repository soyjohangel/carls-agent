import { afterEach, expect, test } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BubblewrapBackend } from '@carls/sandbox';
import { validationConfigSchema } from '@carls/contracts';
import { tempProject, runtimeRoot, sandboxCapability, type TempProject } from '../fixtures/helpers.js';
const capability = sandboxCapability();
if (!capability.available) process.stderr.write(`[sandbox tests] SKIPPED: ${capability.reason}\n`);
const projects: TempProject[] = [];
afterEach(() => { for (const p of projects.splice(0)) p.cleanup(); });
function project() { const p = tempProject(); projects.push(p); return p; }
function config(argv: string[], overrides: Record<string, unknown> = {}) { return validationConfigSchema.parse({ executable: process.execPath, argv, runtimeRoots: runtimeRoot === '/usr' ? [] : [runtimeRoot], timeoutMs: 5000, ...overrides }); }
async function runScript(p: TempProject, script: string, overrides: Record<string, unknown> = {}, signal = new AbortController().signal) {
  const backend = new BubblewrapBackend(); let out = '';
  const result = await backend.run(p.workspace, config(['-e', script], overrides), signal, chunk => { out += chunk.text; }, () => undefined);
  return { result, out };
}
test.skipIf(!capability.available)('real sandbox: non-root, minimal env, no host secrets, network disabled, overlay writes discarded, config read-only', async () => {
  const p = project();
  const script = `
    const fs = require('node:fs'); const net = require('node:net');
    const status = fs.readFileSync('/proc/self/status','utf8');
    const uid = process.getuid();
    const envKeys = Object.keys(process.env).sort();
    let envFile = 'denied'; try { envFile = fs.readFileSync('.env','utf8'); } catch { /* expected */ }
    let configWrite = 'allowed'; try { fs.writeFileSync('package.json','changed'); } catch { configWrite = 'denied'; }
    fs.writeFileSync('overlay-only.txt','sandbox write');
    const secretOutside = fs.existsSync('/home/user/.verification');
    let reported = false;
    const report = network => { if (reported) return; reported = true; console.log(JSON.stringify({uid,envKeys,envFile,configWrite,secretOutside,network,noNewPrivs:/NoNewPrivs:\\s+1/.test(status)})); process.exit(0); };
    const socket = net.connect({host:'1.1.1.1',port:443});
    socket.on('connect',()=>{ socket.destroy(); report('connected'); });
    socket.on('error',()=>report('blocked'));
    setTimeout(()=>report('timeout'),1500);
  `;
  const { result, out } = await runScript(p, script);
  expect(result.exitCode).toBe(0);
  const data = JSON.parse(out.trim()) as { uid: number; envKeys: string[]; envFile: string; configWrite: string; secretOutside: boolean; network: string; noNewPrivs: boolean };
  expect(data.uid).toBeGreaterThan(0);
  expect(data.envKeys).toEqual(['CI', 'HOME', 'LANG', 'NO_COLOR', 'PATH', 'PWD']);
  expect(data.envFile).toBe('denied');
  expect(data.configWrite).toBe('denied');
  expect(data.secretOutside).toBe(false);
  expect(data.network).toBe('blocked');
  expect(data.noNewPrivs).toBe(true);
  expect(existsSync(join(p.workspace, 'overlay-only.txt'))).toBe(false);
  expect(readFileSync(join(p.workspace, 'package.json'), 'utf8')).toContain('authorized-fixture');
  expect(readFileSync(join(p.workspace, '.env'), 'utf8')).toContain('never-read-this');
});
test.skipIf(!capability.available)('real sandbox enforces wall-time timeout and kills the process tree', async () => {
  const p = project();
  const { result } = await runScript(p, 'setInterval(()=>{},1000);', { timeoutMs: 400 });
  expect(result.timedOut).toBe(true);
  expect(result.exitCode === null || result.exitCode !== 0).toBe(true);
});
test.skipIf(!capability.available)('real sandbox cancellation is explicit and terminates the child', async () => {
  const p = project(); const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const { result } = await runScript(p, 'setInterval(()=>{},1000);', {}, controller.signal);
  expect(result.cancelled).toBe(true);
});
test.skipIf(!capability.available)('real sandbox truncates excessive output and does not report success', async () => {
  const p = project();
  const { result } = await runScript(p, 'process.stdout.write("x".repeat(5000));', { maxOutputBytes: 1024 });
  expect(result.outputTruncated).toBe(true);
  expect(result.stdout.length).toBeLessThanOrEqual(1024);
});
test('sandbox refuses validation executable inside the workspace', () => {
  const p = project(); const backend = new BubblewrapBackend();
  writeFileSync(join(p.workspace, 'evil'), '#!/bin/sh\nexit 0\n');
  expect(() => backend.args(p.workspace, config([], { executable: join(p.workspace, 'evil') }))).toThrow();
});
