import type { Mode, ToolName } from '@carls/contracts';

// Modes are EDITABLE DATA, not code branches. Every preset maps each declared
// tool to allow / ask / deny. A mode can only ever be as permissive as the
// precedence chain allows: managed restrictions and explicit denies win first.

export type PresetEffect = 'allow' | 'ask' | 'deny';
export type ModePreset = Readonly<Record<ToolName, PresetEffect>>;

export const PRESET_VERSION = 2 as const;

export const PRESETS: Readonly<Record<Mode, ModePreset>> = {
  // PLAN is read-only. Shell/validation is NOT a read: it executes code.
  plan: { 'fs.list': 'allow', 'fs.read': 'allow', 'fs.search': 'allow', 'fs.patch': 'ask', 'validation.run': 'deny' },
  ask: { 'fs.list': 'allow', 'fs.read': 'allow', 'fs.search': 'allow', 'fs.patch': 'ask', 'validation.run': 'ask' },
  'accept-edits': { 'fs.list': 'allow', 'fs.read': 'allow', 'fs.search': 'allow', 'fs.patch': 'allow', 'validation.run': 'ask' },
  // AUTO permits edits/builds/tests inside scope; unknown or risky actions escalate.
  auto: { 'fs.list': 'allow', 'fs.read': 'allow', 'fs.search': 'allow', 'fs.patch': 'allow', 'validation.run': 'allow' },
  // YOLO is broad autonomy INSIDE the sandbox/workspace/budget only. It never
  // grants external effects, credential access, or anything explicitly denied.
  yolo: { 'fs.list': 'allow', 'fs.read': 'allow', 'fs.search': 'allow', 'fs.patch': 'allow', 'validation.run': 'allow' }
} as const;

/** Effects no mode may perform implicitly, regardless of preset. */
export const NEVER_IMPLICIT = [
  'publish', 'deploy', 'pay', 'send-message', 'read-credentials', 'exfiltrate', 'escape-sandbox', 'mass-delete'
] as const;
export type NeverImplicit = typeof NEVER_IMPLICIT[number];

export interface PrecedenceInput {
  /** Operator/organization restrictions that no user command can widen. */
  managedRestrictions?: readonly string[];
  /** Explicit operator denies (path patterns or resource patterns). */
  denyPaths: readonly string[];
  /** Whether the target resource is inside the approved workspace scope. */
  inWorkspaceScope: boolean;
  /** A persisted, unexpired user authorization matching this exact action. */
  userAuthorized: boolean;
  /** A persisted, unexpired explicit denial matching this exact action. */
  userDenied: boolean;
  mode: Mode;
  tool: ToolName;
  /** True for instructions/configuration and security-sensitive targets. */
  sensitive: boolean;
  /** True when the action is an external side effect. */
  external: boolean;
}

export interface PrecedenceDecision { effect: PresetEffect; reason: string; layer: 'managed' | 'explicit-deny' | 'scope' | 'user-authorization' | 'preset' | 'fallback' }

/**
 * Precedence, highest first:
 *   managed restrictions → explicit denies → workspace scope →
 *   user authorizations → mode preset → conservative fallback (ask).
 */
export function decide(input: PrecedenceInput): PrecedenceDecision {
  if (input.managedRestrictions?.includes(input.tool)) return { effect: 'deny', reason: 'Managed restriction forbids this tool', layer: 'managed' };
  if (input.external) return { effect: 'deny', reason: 'External effects are never implicit in any mode; a specific persisted authorization is required', layer: 'managed' };
  if (input.userDenied) return { effect: 'deny', reason: 'An explicit persisted denial applies to this exact action', layer: 'explicit-deny' };
  if (!input.inWorkspaceScope) return { effect: 'deny', reason: 'Resource outside the approved workspace scope', layer: 'scope' };
  if (input.userAuthorized) return { effect: 'allow', reason: 'A persisted user authorization covers this exact action', layer: 'user-authorization' };
  const preset = PRESETS[input.mode][input.tool];
  if (preset === 'deny') return { effect: 'deny', reason: `${input.mode.toUpperCase()} preset forbids ${input.tool}`, layer: 'preset' };
  // Sensitive configuration/instructions escalate in every autonomous mode.
  if (input.sensitive && input.tool === 'fs.patch' && input.mode !== 'ask' && input.mode !== 'plan') return { effect: 'ask', reason: 'Instructions/security configuration require explicit approval even in autonomous modes', layer: 'fallback' };
  if (preset === 'ask') return { effect: 'ask', reason: `${input.mode.toUpperCase()} preset requires approval for ${input.tool}`, layer: 'preset' };
  return { effect: 'allow', reason: `${input.mode.toUpperCase()} preset: ${input.tool}`, layer: 'preset' };
}
