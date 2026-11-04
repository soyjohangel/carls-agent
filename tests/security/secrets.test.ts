import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guards against committing credentials. Scans the git-tracked tree only:
// untracked local files are the operator's business, tracked ones are published.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const git = (args: string[]): string => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const tracked = (): string[] => git(['ls-files', '-z']).split('\0').filter(Boolean);

// Patterns are assembled at runtime so this file does not itself match them.
const credentialPatterns: { name: string; pattern: RegExp }[] = [
  { name: 'GitHub OAuth token', pattern: new RegExp(['gho', '[A-Za-z0-9]{36}'].join('_')) },
  { name: 'GitHub personal access token', pattern: new RegExp(['ghp', '[A-Za-z0-9]{36}'].join('_')) },
  { name: 'GitHub fine-grained token', pattern: new RegExp(['github', 'pat', '[A-Za-z0-9_]{60,}'].join('_')) },
  { name: 'OpenAI-style secret key', pattern: new RegExp(['sk', '[A-Za-z0-9_-]{24,}'].join('-')) },
  { name: 'AWS access key id', pattern: new RegExp(['AKIA', '[0-9A-Z]{16}'].join('')) },
  { name: 'Slack bot token', pattern: new RegExp(['xoxb', '[0-9A-Za-z-]{20,}'].join('-')) },
  { name: 'Private key block', pattern: new RegExp(['-----BEGIN', '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----'].join(' ')) },
  { name: 'Bearer literal credential', pattern: /Authorization["']?\s*[:=]\s*["']Bearer\s+[A-Za-z0-9._-]{24,}/i }
];

const forbiddenPaths = [/(^|\/)\.env$/, /(^|\/)\.env\.(?!example$)/, /(^|\/)hosts\.yml$/, /(^|\/)credentials$/, /(^|\/)id_rsa$/, /(^|\/)id_ed25519$/, /\.pem$/, /(^|\/)\.netrc$/, /(^|\/)\.git-credentials$/];
const binaryExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.pdf', '.sqlite']);

describe('repository secret hygiene', () => {
  it('does not track credential files', () => {
    const offenders = tracked().filter(path => forbiddenPaths.some(pattern => pattern.test(path)));
    expect(offenders, `tracked credential files: ${offenders.join(', ')}`).toEqual([]);
  });

  it('gitignore covers local credential and state paths', () => {
    const ignore = readFileSync(join(repoRoot, '.gitignore'), 'utf8');
    for (const required of ['.env', '.env.*', '!.env.example', '*.sqlite', '.carls/', 'node_modules/']) {
      expect(ignore, `.gitignore must contain ${required}`).toContain(required);
    }
    for (const path of ['.env', '.env.local', '.env.production', 'hosts.yml', '.netrc', '.git-credentials', 'state/carls.sqlite']) {
      const ignored = ((): boolean => { try { git(['check-ignore', '--quiet', '--no-index', path]); return true; } catch { return false; } })();
      expect(ignored, `${path} must be gitignored`).toBe(true);
    }
    expect(((): boolean => { try { git(['check-ignore', '--quiet', '--no-index', '.env.example']); return true; } catch { return false; } })(), '.env.example must stay tracked').toBe(false);
  });

  it('no tracked text file contains a credential pattern', () => {
    const findings: string[] = [];
    for (const path of tracked()) {
      if (binaryExtensions.has(path.slice(path.lastIndexOf('.')))) continue;
      if (path === 'tests/security/secrets.test.ts') continue; // pattern definitions, assembled at runtime
      let content: string;
      try { content = readFileSync(join(repoRoot, path), 'utf8'); } catch { continue; }
      for (const { name, pattern } of credentialPatterns) if (pattern.test(content)) findings.push(`${path}: ${name}`);
    }
    expect(findings, `credential patterns found:\n${findings.join('\n')}`).toEqual([]);
  });

  it('the pattern detector actually detects a planted credential', () => {
    // Positive control: a scanner that matches nothing would pass vacuously.
    const planted = ['gho', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    expect(credentialPatterns.some(({ pattern }) => pattern.test(planted))).toBe(true);
    const plantedKey = ['sk', 'projA1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('-');
    expect(credentialPatterns.some(({ pattern }) => pattern.test(plantedKey))).toBe(true);
  });
});
