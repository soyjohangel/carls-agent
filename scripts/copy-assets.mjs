import { cp, chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSET_MANIFEST, verifyAssets } from './assets.mjs';

// Copies every declared non-TS artifact into the built tree, then VERIFIES the
// result. `tsc -b` alone leaves a daemon that starts against an older schema, so
// this step is part of `pnpm build` and fails loudly rather than silently.
const repo = fileURLToPath(new URL('../', import.meta.url));

for (const group of ASSET_MANIFEST) {
  const from = join(repo, group.from);
  const to = join(repo, group.to);
  await mkdir(to, { recursive: true });
  await cp(from, to, { recursive: true });
  await chmod(to, group.dirMode);
  const { readdir } = await import('node:fs/promises');
  for (const name of await readdir(to)) {
    if (group.extensions.some(extension => name.endsWith(extension))) await chmod(join(to, name), group.fileMode);
  }
}

const report = verifyAssets(repo);
if (!report.ok) {
  process.stderr.write('BUILD ASSET VERIFICATION FAILED:\n');
  for (const problem of report.problems) process.stderr.write(`  - ${problem}\n`);
  process.exit(1);
}
for (const group of report.groups) process.stdout.write(`assets ${group.id}: ${String(group.actual)}/${String(group.expected)} copied and checksummed\n`);
for (const entry of report.rootFiles) process.stdout.write(`assets root: ${entry.path} present\n`);
