# ADR 0006 — Effect journal and recovery without replay (subphase 2.4)

Date: 2026-11-04. Status: accepted.

## Context

Before 2.4 an interrupted invocation was reconciled with ad-hoc logic in the engine. That worked for patches but had no explicit contract, no idempotency identity, and no rule that distinguished a read from an external side effect. It also allowed a model to propose the same mutation again under a new call id.

## Decision

### What is promised, and what is not
1. **No exactly-once claim.** CARLS cannot make an arbitrary external effect atomic with a local database write. The promise is narrower and checkable:
   - an effect recorded as **confirmed** is never executed again within the run;
   - an effect whose outcome cannot be proven becomes **ambiguous** and is never retried automatically.
2. **Git rollback is not external undo.** Reverting the workspace does not retract an email, a deployment or a payment. Those are `external` and always require a human decision.

### Ordering
3. **`started` + idempotency key are durable BEFORE the effect.** `EffectJournal.begin()` writes `effect_state='started'`, the effect class and the key inside the same short transaction that marks the invocation started, before `runTool` is called.
4. **`confirmed` only after the effect is observed.** The journal transitions to `confirmed` in the same transaction that stores the tool result and the tool message, so a result can never exist without its confirmation, nor vice versa.
5. **States:** `proposed → approved|denied → started → confirmed|failed|ambiguous`, stored in `invocations.effect_state`. `ambiguous` maps to the existing invocation state `unknown` to keep the 1.x event and data contract intact.

### Recovery rules by effect class
6. **`read`** (fs.read/list/search): no effect, therefore `read-only` and safe to retry.
7. **`workspace-write`** (fs.patch): resolved by **hash comparison only**.
   - current hash equals the intended post-image → `hash-verified`, confirmed, **not replayed**;
   - current hash equals the pre-image → `original-hash-verified`, not applied, **not retried automatically**;
   - anything else → `ambiguous`, run **blocked** for review.
8. **`process`** (validation/build): never re-run automatically. It may have had side effects, so an interrupted process is `ambiguous` and blocks.
9. **`external`**: always `ambiguous` and blocked. Never auto-retried under any mode.
10. **Unknown is ambiguous, not transient.** This mirrors the 2.2 retry classification.

### Duplicate suppression
11. **Effect identity excludes the model's call id.** `effectFingerprint(runId, tool, argumentDigest)` identifies the mutation itself, so a re-proposal under a fresh call id is recognised. `EffectJournal.alreadyConfirmed()` compares durable invocation data, so it survives restarts.
12. **Only effectful tools are deduplicated.** Reads are idempotent and validation is expected to run repeatedly; deduplicating them would break legitimate flow.
13. **A refused duplicate is recorded, not silent.** The invocation becomes `denied` with `recovery: 'already-confirmed'` and an `effect.skipped` event.
14. **Defence in depth, honestly described.** For `fs.patch` the hash precondition usually rejects a stale re-proposal *before* the dedup guard is reached. The guard is the primary protection for `external` effects, where no local precondition exists. The test accepts either documented protection and asserts the file was written exactly once.

### Checkpoints and resume
15. Checkpoints are written only at safe boundaries (after a tool outcome and its provider result commit, at pause/block, and at recovery reconciliation), never mid-effect.
16. Resume verifies the workspace against the checkpoint's file fingerprints and git status hash. Any external change blocks the run instead of overwriting it.
17. **A crashed engine's lease is not stolen.** Recovery refuses while the lease is live and proceeds only after expiry; verified with a real `SIGKILL` where the stale claim still recorded the dead PID.

## Alternatives considered

- **Claim exactly-once execution.** Rejected as unachievable across process and network boundaries; it would be a false guarantee.
- **Retry interrupted shell/validation automatically.** Rejected: a build may have published, installed or mutated state before dying.
- **Key the dedup guard on call id.** Rejected after implementation: a model re-proposing the same edit under a new call id produced a different key and the guard never fired. Effect identity must exclude the call id.
- **Invent new recovery reason strings.** Rejected: the 1.x contract already published `hash-verified`, `original-hash-verified` and `read-only`; the journal preserves them rather than breaking consumers.
- **Steal the lease on restart.** Rejected: two engines could then write concurrently. Waiting for expiry is the price of fencing.

## Consequences

- Verified with a **real `SIGKILL`** of the engine mid-validation: `started` + key were durable, the effect resolved to `ambiguous`, the run ended `blocked`, the validation command was **not** executed a second time (1 → 1), and the confirmed patch was not re-applied.
- Recovery does not need the model: the acceptance script injects a provider that fails if called, and recovery still completes.
- The cost is explicit human intervention for ambiguous effects. That is intended.
- Still not implemented: external effect adapters (there are none yet), operator-driven resolution of an ambiguous external effect, and cross-run effect deduplication.
