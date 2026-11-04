import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const run = (args, opts = {}) => execFileSync(node, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const version = run(['apps/cli/dist/main.js', '--version']).trim();
if (version !== '0.2.0') throw new Error(`Unexpected CLI version: ${version}`);
const schema = JSON.parse(run(['apps/cli/dist/main.js', 'schema', 'config']));
if (schema.type !== 'object') throw new Error('Config schema missing');
const doctor = JSON.parse(run(['apps/cli/dist/main.js', 'doctor', '--workspace', repo]));
if (!doctor.data.supportedNode || doctor.data.sandboxError) throw new Error(`Doctor failed: ${JSON.stringify(doctor)}`);
if (doctor.data.phase !== 2) throw new Error('Doctor must report phase 2');
run(['scripts/validate-design.mjs'], { stdio: 'inherit' });
const apiSchema = JSON.parse(run(['apps/cli/dist/main.js', 'schema', 'api']));
if (apiSchema.apiVersion !== 1) throw new Error('API schema must be versioned');
// Regression guard: the default demo must not rewrite committed evidence artifacts.
const evidenceFiles = ['phase1-demo.json', 'phase1-demo.diff', 'phase1-validation.json'];
const fingerprint = () => evidenceFiles.map(name => {
  const path = join(repo, 'docs/evidence', name);
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
});
const before = fingerprint();
run(['tests/integration/demo.mjs'], { stdio: 'inherit' });
const after = fingerprint();
if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Demo rewrote committed evidence; `pnpm verify` must leave the worktree clean. Use `pnpm demo:evidence` to refresh explicitly.');
console.log('Smoke passed: CLI, schema (config+api), doctor, palette, deterministic vertical demo. Live provider remains unverified without credentials.');
