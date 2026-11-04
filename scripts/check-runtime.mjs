// Fails fast when the toolchain does not match the pinned versions in package.json.
// This is a reproducibility gate, not a security boundary.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const problems = [];

const expectedNode = pkg.engines?.node;
if (typeof expectedNode !== 'string' || !/^\d+\.\d+\.\d+$/.test(expectedNode)) {
  problems.push(`package.json engines.node must pin an exact version (found ${JSON.stringify(expectedNode)}).`);
} else if (process.versions.node !== expectedNode) {
  problems.push(`Node ${process.versions.node} is running; this repository pins Node ${expectedNode}.
  Install it (for example: nvm install ${expectedNode} && nvm use ${expectedNode}) and re-run.
  Node executable in use: ${process.execPath}`);
}

const expectedPnpm = typeof pkg.packageManager === 'string' ? /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager)?.[1] : undefined;
const userAgent = process.env.npm_config_user_agent ?? '';
const actualPnpm = /pnpm\/(\d+\.\d+\.\d+)/.exec(userAgent)?.[1];
if (!expectedPnpm) {
  problems.push(`package.json packageManager must pin an exact pnpm version (found ${JSON.stringify(pkg.packageManager)}).`);
} else if (actualPnpm && actualPnpm !== expectedPnpm) {
  problems.push(`pnpm ${actualPnpm} is running; this repository pins pnpm ${expectedPnpm}. Run: corepack prepare pnpm@${expectedPnpm} --activate`);
} else if (!actualPnpm) {
  problems.push(`Could not detect pnpm from npm_config_user_agent. Run verification through pnpm ${expectedPnpm}, not npm or bare node.`);
}

const nvmrc = readFileSync(new URL('../.nvmrc', import.meta.url), 'utf8').trim();
if (typeof expectedNode === 'string' && nvmrc !== expectedNode) {
  problems.push(`.nvmrc pins ${nvmrc} but package.json engines.node pins ${expectedNode}; they must agree.`);
}

if (problems.length > 0) {
  process.stderr.write(`Runtime version check failed:\n\n${problems.map(p => `- ${p}`).join('\n')}\n\nRepository root: ${root}\n`);
  process.exit(1);
}
process.stdout.write(`Runtime OK: node ${process.versions.node}, pnpm ${actualPnpm ?? expectedPnpm}\n`);
