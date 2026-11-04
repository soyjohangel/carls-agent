import { createHash } from 'node:crypto';
import { PRESET_VERSION, decide } from './presets.js';
export * from './presets.js';
import { posix } from 'node:path';
import { modeSchema, type Mode, type PolicyRevision, type ToolArguments, type ToolName, type Approval } from '@carls/contracts';
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export const HARD_DENY = ['.git', '.env', '.env.*', '**/.env', '**/.env.*', '.ssh', '**/.ssh', '.aws', '**/.aws', '.netrc', '**/.netrc', '.npmrc', '**/.npmrc', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*'];
export const SENSITIVE_CONFIG = ['AGENTS.md', '**/AGENTS.md', 'palette.json', '**/palette.json', '.github', '**/.github', 'package.json', '**/package.json', 'pnpm-lock.yaml', '**/pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig*.json', '**/tsconfig*.json', 'eslint.config.*', '**/eslint.config.*'];
const normalize = (path: string): string => posix.normalize(path).replace(/^\.\//, '');
export function matches(path: string, pattern: string): boolean {
  const clean = normalize(path);
  const glob = normalize(pattern);
  // eslint-disable-next-line no-control-regex -- internal glob sentinels, not terminal sanitization
  const expression = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '\u0003').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*').replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*').replace(/\u0003/g, '[^/]');
  return new RegExp(`^${expression}(?:/.*)?$`).test(clean);
}
export const isHardDenied = (path: string): boolean => HARD_DENY.some(pattern => matches(path, pattern));
export const isSensitiveConfig = (path: string): boolean => SENSITIVE_CONFIG.some(pattern => matches(path, pattern));
export function createPolicy(id: string, workspaceId: string, mode: Mode, denyPaths: string[], askPaths: string[]): PolicyRevision {
  modeSchema.parse(mode);
  const base = { id, revision: 1, presetVersion: PRESET_VERSION, mode, workspaceId, denyPaths, askPaths };
  return { ...base, digest: sha256(JSON.stringify(base)) };
}
export interface Decision { effect: 'allow' | 'ask' | 'deny'; reason: string }
export function evaluate(policy: PolicyRevision, args: ToolArguments, resources: string[]): Decision {
  const path = 'path' in args ? args.path : null;
  if (path && isHardDenied(path)) return { effect: 'deny', reason: 'Credential, VCS internals or explicit hard-deny path' };
  if (resources.some(resource => resource.startsWith('workspace:') === false && resource.startsWith('validation:') === false)) return { effect: 'deny', reason: 'Resource outside approved scope' };
  if (policy.denyPaths.some(pattern => path ? matches(path, pattern) : resourceMatches(resources, pattern))) return { effect: 'deny', reason: 'Operator denial' };
  if (policy.askPaths.some(pattern => path ? matches(path, pattern) : resourceMatches(resources, pattern))) return { effect: 'ask', reason: 'Operator ask scope' };
  // The precedence chain lives in one place and is data-driven, so a new mode is
  // a preset row rather than a new code branch.
  const decision = decide({
    denyPaths: policy.denyPaths,
    inWorkspaceScope: true, // scope was already enforced above
    userAuthorized: false,  // persisted authorizations are checked by the engine
    userDenied: false,      // persisted denials are checked by the engine
    mode: policy.mode,
    tool: args.tool,
    sensitive: path !== null && isSensitiveConfig(path),
    external: false         // no external adapter exists in Phase 2
  });
  return { effect: decision.effect, reason: decision.reason };
}
function resourceMatches(resources: string[], pattern: string): boolean { return resources.some(resource => resource.startsWith('workspace:') && matches(resource.slice('workspace:'.length), pattern)); }
export function denialMatches(approval: Approval, invocation: { id: string; runId: string; workspaceId: string; name: ToolName; argumentDigest: string; resources: string[]; policyRevisionId: string }): boolean {
  if (approval.state !== 'denied' || approval.action !== invocation.name || approval.argumentDigest !== invocation.argumentDigest || approval.policyRevisionId !== invocation.policyRevisionId) return false;
  if (JSON.stringify(approval.resources) !== JSON.stringify(invocation.resources)) return false;
  if (approval.scope === 'workspace') return approval.workspaceId === invocation.workspaceId;
  return approval.runId === invocation.runId && (approval.scope === 'run' || approval.invocationId === invocation.id);
}
export function approvalMatches(approval: Approval, invocation: { id: string; runId: string; workspaceId: string; name: ToolName; argumentDigest: string; resources: string[]; policyRevisionId: string }, now = Date.now()): boolean {
  if (approval.state !== 'allowed' || Date.parse(approval.expiresAt) <= now) return false;
  if (approval.action !== invocation.name || approval.argumentDigest !== invocation.argumentDigest || approval.policyRevisionId !== invocation.policyRevisionId) return false;
  if (JSON.stringify(approval.resources) !== JSON.stringify(invocation.resources)) return false;
  if (approval.scope === 'workspace') return approval.workspaceId === invocation.workspaceId;
  return approval.runId === invocation.runId && (approval.scope === 'run' || approval.invocationId === invocation.id);
}
export function canonicalArguments(args: ToolArguments): ToolArguments {
  if ('path' in args) return { ...args, path: normalize(args.path) };
  return args;
}
