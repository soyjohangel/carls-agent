import { createHash } from 'node:crypto';
import type { Repository } from '@carls/storage';
import type { ToolInvocation, ToolName } from '@carls/contracts';

// Effect journal. CARLS does NOT promise exactly-once execution. It promises a
// narrower, checkable property: an effect that has been CONFIRMED is never
// executed again, and an effect whose outcome cannot be proven is never retried
// automatically — it becomes ambiguous and requires a human decision.
//
// The ordering rule is: persist `started` + idempotency key BEFORE the effect,
// and persist `confirmed` only after the effect is observed. A crash between the
// two leaves `started` with no result, which recovery must resolve by evidence,
// never by replay.

export type EffectState = 'proposed' | 'approved' | 'denied' | 'started' | 'confirmed' | 'failed' | 'ambiguous';
export type EffectClass = 'read' | 'workspace-write' | 'process' | 'external';

export interface RecoveryDecision {
  effectState: EffectState;
  action: 'hash-verified' | 'original-hash-verified' | 'read-only' | 'operator-review-required' | 'skip-confirmed';
  reason: string;
  evidence: Record<string, unknown>;
}

export function effectClassFor(tool: ToolName): EffectClass {
  if (tool === 'fs.read' || tool === 'fs.list' || tool === 'fs.search') return 'read';
  if (tool === 'fs.patch') return 'workspace-write';
  return 'process';
}

/** Per-invocation key, stable across retries of that invocation. */
export function idempotencyKey(runId: string, callId: string, argumentDigest: string): string {
  return createHash('sha256').update(`${runId}\u0000${callId}\u0000${argumentDigest}`).digest('hex');
}

/**
 * Identity of the EFFECT itself, independent of the model's call id. A model that
 * proposes the same mutation again under a fresh call id must not cause a second
 * write. Only used for effectful tools: reads are idempotent and validation is
 * expected to run repeatedly, so neither is deduplicated.
 */
export function effectFingerprint(runId: string, tool: ToolName, argumentDigest: string): string {
  return createHash('sha256').update(`${runId}\u0000effect\u0000${tool}\u0000${argumentDigest}`).digest('hex');
}

/** Tools whose confirmed effects must never be repeated within a run. */
export function requiresEffectDeduplication(tool: ToolName): boolean {
  const effectClass = effectClassFor(tool);
  return effectClass === 'workspace-write' || effectClass === 'external';
}

export class EffectJournal {
  constructor(private readonly repository: Repository) {}

  /** Write `started` and the idempotency key BEFORE the effect happens. */
  begin(invocation: ToolInvocation): void {
    const effectClass = effectClassFor(invocation.name);
    const key = idempotencyKey(invocation.runId, invocation.callId, invocation.argumentDigest);
    this.repository.database.db.prepare(
      "UPDATE invocations SET effect_state='started', effect_class=?, idempotency_key=? WHERE id=?"
    ).run(effectClass, key, invocation.id);
  }

  mark(id: string, effectState: EffectState): void {
    this.repository.database.db.prepare('UPDATE invocations SET effect_state=? WHERE id=?').run(effectState, id);
  }

  stateOf(id: string): { effectState: EffectState; effectClass: EffectClass; idempotencyKey: string | null } {
    const row = this.repository.database.db.prepare('SELECT effect_state, effect_class, idempotency_key FROM invocations WHERE id=?').get(id) as
      { effect_state: EffectState; effect_class: EffectClass; idempotency_key: string | null } | undefined;
    if (!row) throw new Error(`invocation not found: ${id}`);
    return { effectState: row.effect_state, effectClass: row.effect_class, idempotencyKey: row.idempotency_key };
  }

  /**
   * Has this exact EFFECT already been confirmed anywhere in the run, regardless
   * of which call id proposed it? Compared from the durable invocation data so it
   * survives restarts and does not depend on a stored fingerprint column.
   */
  alreadyConfirmed(runId: string, tool: ToolName, argumentDigest: string, exceptId: string): boolean {
    if (!requiresEffectDeduplication(tool)) return false;
    const rows = this.repository.database.db.prepare(
      "SELECT id, data FROM invocations WHERE run_id=? AND effect_state='confirmed' AND id<>?"
    ).all(runId, exceptId) as unknown as { id: string; data: string }[];
    const wanted = effectFingerprint(runId, tool, argumentDigest);
    return rows.some(row => {
      const stored = JSON.parse(row.data) as { name: ToolName; argumentDigest: string };
      return effectFingerprint(runId, stored.name, stored.argumentDigest) === wanted;
    });
  }

  /**
   * Resolve an invocation left `started` with no result, using EVIDENCE ONLY.
   * The caller supplies the current file hash reader so this module stays free
   * of filesystem policy.
   */
  resolveInterrupted(invocation: ToolInvocation, readCurrentHash: (path: string) => string | null): RecoveryDecision {
    const effectClass = effectClassFor(invocation.name);
    if (invocation.state === 'completed') return { effectState: 'confirmed', action: 'skip-confirmed', reason: 'Effect already confirmed; not executed again', evidence: {} };
    if (effectClass === 'read') return { effectState: 'failed', action: 'read-only', reason: 'Read-only invocation has no effect; safe to retry', evidence: { effectClass } };
    if (effectClass === 'external') return { effectState: 'ambiguous', action: 'operator-review-required', reason: 'External effect may or may not have happened; never retried automatically', evidence: { effectClass } };
    if (invocation.name === 'fs.patch' && invocation.effects) {
      const current = readCurrentHash(invocation.effects.path);
      if (current !== null && current === invocation.effects.afterHash) return { effectState: 'confirmed', action: 'hash-verified', reason: 'Postcondition hash matches the intended result; effect verified, not replayed', evidence: { path: invocation.effects.path, afterHash: current } };
      if (current !== null && current === invocation.effects.beforeHash) return { effectState: 'failed', action: 'original-hash-verified', reason: 'File still matches the pre-image; the patch was not applied and is not retried automatically', evidence: { path: invocation.effects.path, beforeHash: current } };
      return { effectState: 'ambiguous', action: 'operator-review-required', reason: 'File matches neither the pre-image nor the intended result; the workspace changed and requires review', evidence: { path: invocation.effects.path, currentHash: current, beforeHash: invocation.effects.beforeHash, afterHash: invocation.effects.afterHash } };
    }
    // A process (validation/build) is never auto-rerun: it may have had side effects.
    return { effectState: 'ambiguous', action: 'operator-review-required', reason: 'Process invocation was interrupted after start; it is not re-run automatically', evidence: { effectClass } };
  }
}
