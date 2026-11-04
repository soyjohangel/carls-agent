import { isHardDenied, matches } from '@carls/policy';
import type { AgentRole, TaskSpec } from '@carls/contracts';
import type { Mode, ToolName } from '@carls/contracts';

// A worker's authority is the INTERSECTION of the run's permissions and its
// TaskSpec. Intersection can only ever remove authority. There is no code path
// here that adds a tool, widens a pattern, enables the network, or grants an
// approval: a worker can never approve its own actions.

export interface RunPermissions {
  mode: Mode;
  tools: readonly ToolName[];
  writablePatterns: readonly string[];
  readablePatterns: readonly string[];
  network: boolean;
  denyPaths: readonly string[];
}

export interface PermissionDenial {
  kind: 'tool' | 'write' | 'read' | 'network' | 'role' | 'hard-deny';
  value: string;
  reason: string;
}

export interface EffectivePermissions {
  mode: Mode;
  tools: ToolName[];
  modifiableFiles: string[];
  readable: string[];
  network: boolean;
  /** Always false. Approvals belong to the operator, never to a worker. */
  canApprove: false;
  denied: PermissionDenial[];
}

/**
 * What a role may ever do, regardless of what the run or the spec asks for.
 * The coordinator plans and delegates: it is NOT a fourth implementer, so it
 * gets no write tool and no execution tool. The reviewer reads and validates but
 * does not patch; the integrator is the role that applies reviewed work.
 */
export const ROLE_TOOL_CEILING: Readonly<Record<AgentRole, readonly ToolName[]>> = {
  coordinator: ['fs.list', 'fs.read', 'fs.search'],
  worker: ['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run'],
  reviewer: ['fs.list', 'fs.read', 'fs.search', 'validation.run'],
  integrator: ['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run']
};

const READ_ONLY_ROLES: readonly AgentRole[] = ['coordinator', 'reviewer'];

/**
 * Conservative glob containment: true only when `run` provably covers `spec`.
 * When containment cannot be established cheaply the answer is false, because
 * guessing "probably covered" is how a worker ends up with parent privileges.
 */
export function patternCoveredBy(specPattern: string, runPattern: string): boolean {
  if (runPattern === '**') return true;
  if (specPattern === runPattern) return true;
  if (runPattern.endsWith('/**')) {
    const prefix = runPattern.slice(0, -2); // keep trailing slash
    return specPattern === runPattern.slice(0, -3) || specPattern.startsWith(prefix);
  }
  // A concrete spec path may be covered by a wildcard the run already grants.
  if (!/[*?]/.test(specPattern)) return matches(specPattern, runPattern);
  return false;
}

function intersectPatterns(
  requested: readonly string[],
  granted: readonly string[],
  denyPaths: readonly string[],
  kind: 'write' | 'read',
  denied: PermissionDenial[]
): string[] {
  const kept: string[] = [];
  for (const pattern of requested) {
    if (isHardDenied(pattern)) {
      denied.push({ kind: 'hard-deny', value: pattern, reason: 'hard-denied path class; no mode or spec may grant it' });
      continue;
    }
    if (denyPaths.some(deniedPattern => patternCoveredBy(pattern, deniedPattern) || deniedPattern === pattern)) {
      denied.push({ kind, value: pattern, reason: 'operator denial wins over the task spec' });
      continue;
    }
    if (!granted.some(runPattern => patternCoveredBy(pattern, runPattern))) {
      denied.push({ kind, value: pattern, reason: 'not covered by the run permissions; a spec cannot widen scope' });
      continue;
    }
    if (!kept.includes(pattern)) kept.push(pattern);
  }
  return kept;
}

/**
 * Pure and recomputed on every use, so a run-level mode change (Phase 2
 * semantics: operator-driven, monotonic restrictions win) propagates to workers
 * on their next check instead of being frozen into the TaskSpec at spawn time.
 */
export function intersectPermissions(run: RunPermissions, spec: TaskSpec): EffectivePermissions {
  const denied: PermissionDenial[] = [];
  const ceiling = ROLE_TOOL_CEILING[spec.role];

  const tools: ToolName[] = [];
  for (const tool of spec.tools) {
    if (!ceiling.includes(tool)) {
      denied.push({ kind: 'role', value: tool, reason: `role ${spec.role} may never use ${tool}` });
      continue;
    }
    if (!run.tools.includes(tool)) {
      denied.push({ kind: 'tool', value: tool, reason: 'not granted to the run' });
      continue;
    }
    if (!tools.includes(tool)) tools.push(tool);
  }

  const writable = READ_ONLY_ROLES.includes(spec.role) ? [] : spec.modifiableFiles;
  if (READ_ONLY_ROLES.includes(spec.role)) {
    for (const pattern of spec.modifiableFiles) {
      denied.push({ kind: 'role', value: pattern, reason: `role ${spec.role} is read-only and cannot modify files` });
    }
  }

  const modifiableFiles = intersectPatterns(writable, run.writablePatterns, run.denyPaths, 'write', denied);
  const readable = intersectPatterns(spec.allowedResources.read, run.readablePatterns, run.denyPaths, 'read', denied);

  let network = false;
  if (spec.allowedResources.network) {
    if (run.network) network = true;
    else denied.push({ kind: 'network', value: 'network', reason: 'the run has no network permission' });
  }

  return { mode: run.mode, tools, modifiableFiles, readable, network, canApprove: false, denied };
}

/** True when the worker may touch `path`; used at execution time, not just at spawn. */
export function mayWrite(effective: EffectivePermissions, path: string): boolean {
  if (isHardDenied(path)) return false;
  if (!effective.tools.includes('fs.patch')) return false;
  return effective.modifiableFiles.some(pattern => matches(path, pattern));
}
