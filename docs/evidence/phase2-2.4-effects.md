# Evidence — subphase 2.4 (effect journal and recovery)

- **Date (UTC):** 2026-11-04
- **Commit:** `3c4634f12fcfdaa0b487f3ef3cdc4724b9c49135`
- **Branch:** `phase-2/2.4-effects`
- **Environment:** Debian GNU/Linux 13 (trixie), Linux 6.1.189+ x86_64, Intel Xeon @ 2.60GHz, 1.9 GiB RAM, Node v24.22.2, pnpm 12.16.1, bubblewrap 0.12.0, ripgrep 14.1.1, util-linux 2.41.5, git 2.47.3.

Results apply to this environment only.

## Clean-clone gate

Command: `bash scripts/verify-clean.sh --log-dir docs/evidence`
Raw log: `docs/evidence/verify-clean-3c4634f-20261104T153315Z.log`

**Result: PASS**, 65 seconds. Pristine clone, frozen install, lint, typecheck, tests, build, smoke, clean worktree. Local gate, **not** independent remote CI.

Test totals: **17 files, 96 tests passed.**

## Real SIGKILL fault injection

Command: `pnpm acceptance:effects` (`node scripts/acceptance-effects.mjs`)
Raw log: `docs/evidence/phase2-2.4-effects-acceptance.log`

**Result: 19/19 checks passed.**

Method: a **child process** runs the real engine against a real workspace, with a real bubblewrap validation command that sleeps 8 seconds. The parent inspects durable SQLite state while the command is in flight, then sends a real `SIGKILL` to the child, then resumes from the same database in the parent process. The provider used during recovery is a stub that **rejects if called**, proving recovery needs no model.

Checks, verbatim:

```
PASS  engine reached the real validation command — supervised process registered
PASS  validation executed exactly once before the kill — 1 run(s)
PASS  started + idempotency key are durable BEFORE the effect completes — 1 started invocation(s)
PASS  the interrupted invocation is the validation process — class=process
PASS  idempotency key persisted for the in-flight effect
PASS  the patch was already confirmed before the kill
PASS  patch effect is present on disk
PASS  engine process was SIGKILLed — signal=SIGKILL
PASS  after the crash the effect is still recorded as started — started
PASS  a live lease from the dead engine is not stolen immediately
PASS  the stale claim records the dead pid
      waiting 30s for the crashed engine's lease to expire
PASS  interrupted process effect resolved to AMBIGUOUS — ambiguous
PASS  run ended BLOCKED for review, not silently continued — blocked
PASS  block reason explains the ambiguity — Process invocation was interrupted after start; it is not re-run automatically
PASS  validation was NOT executed a second time — 1 -> 1
PASS  confirmed patch was NOT applied again
PASS  patch remains confirmed exactly once
PASS  effect.ambiguous event persisted
PASS  recovery.reconciled event persisted
```

### Measurement note

Validation execution was counted from the durable `processes` table, **not** from a marker file. The sandbox runs the workspace as a `tmp-overlay`, so a file written inside it does not persist and would be invalid evidence. The first attempt used a marker and was discarded for that reason.

## SIGKILL fault table

| Cut point | Durable state | Recovery action | Replayed? | Evidence |
|---|---|---|---|---|
| **Before `started`** | `effect_state='proposed'`, `idempotency_key=NULL`, file unchanged | Not treated as an interrupted effect | No | integration test |
| **After `started`, before the effect** | `started` + key; file matches pre-image | `original-hash-verified` → failed, not retried automatically | No | integration test |
| **After the effect, before `confirmed`** | `started` + key; file matches post-image | `hash-verified` → confirmed, **not replayed** | No | integration test |
| **After the effect, workspace in a third state** | `started` + key; neither hash matches | `ambiguous` → run **blocked** | No | integration test |
| **After `confirmed`** | `confirmed` + key | `skip-confirmed`; a re-proposal is refused | No | integration test |
| **Interrupted process (real SIGKILL)** | `started` + key, process registered | `ambiguous` → run **blocked**; command not re-run (1 → 1) | No | **real fault injection** |
| **Interrupted read** | `started` | `read-only` → safe to retry (no effect exists) | Yes, and that is safe | integration test |

## Unit/integration tests — `tests/integration/effect-journal.test.ts` (11 tests)

- Effect classes map correctly (`fs.read/list/search` → read, `fs.patch` → workspace-write, `validation.run` → process).
- Idempotency key is stable for the same logical effect and changes with arguments.
- The four cut points above, each asserted on durable state.
- A confirmed effect is never executed twice; the key is persisted and matches.
- Interrupted process → ambiguous + block; interrupted read → safe to retry.
- The engine journals `started` + key before the effect and `confirmed` after; every executed invocation carries its effect class.
- A duplicate proposal under a **new call id** results in exactly one write. Either the already-confirmed guard or the hash precondition may refuse it; both are documented protections and the test asserts the file contains the change exactly once.

## Defects found and fixed during this subphase

1. **The duplicate guard never fired.** It was keyed on the model's `callId`, so re-proposing the same mutation under a fresh call id produced a different key. Replaced with `effectFingerprint(runId, tool, argumentDigest)`, which excludes the call id, applied only to effectful tools.
2. **New recovery reason strings broke the published contract.** The journal initially returned `verified`/`not-applied`, failing the existing recovery suite that expects `hash-verified`/`original-hash-verified`. The established values were restored rather than changing consumers.
3. **Process-supervision test race.** The group-kill test could terminate the tree before the grandchild was spawned, so the grandchild assertion failed spuriously. It now waits for the grandchild's PID to be recorded *before* terminating.
4. **Invalid evidence method.** A marker file written inside the sandbox overlay does not persist; execution counting was moved to the durable `processes` table.

## Acceptance for 2.4

| Requirement | Status | Evidence |
|---|---|---|
| Persisted invocation state proposed→approved/denied→started→confirmed/failed/ambiguous | Met | `effect_state` column, journal transitions |
| `started` + idempotency key written before the effect | Met | real fault injection, in-flight inspection |
| Crash resolves started-without-result by rules | Met | fault table |
| Idempotent reads retry | Met | `read-only` decision |
| File edits resolved by hash compare | Met | three hash outcomes tested |
| Shell/process not auto-rerun | Met | real SIGKILL, validation 1 → 1 |
| External effects never auto-retry; block | Met by rule | `external` class always ambiguous (no external adapter exists yet) |
| No exactly-once claim | Met | ADR 0006 and limitations state the narrower guarantee |
| Versioned checkpoints at safe points only | Met | checkpoint written after outcome commit, at pause/block, at reconciliation |
| Resume verifies workspace/checkpoint, blocks on external change | Met | existing recovery suite (drift blocks) |
| No confirmed tool executed twice | Met | integration + real fault injection |
| Ambiguous external ends blocked | Met by rule; **not exercised against a real external service** | no external adapter in Phase 2 |

## Explicitly not verified in 2.4
- **External effects against a real service.** The rule is implemented and unit-verified, but no external adapter exists, so no live external call was interrupted. This is a rule-level guarantee, not an integration measurement.
- Live provider integration; independent remote CI; macOS/Windows; soak/endurance.
- PLAN/AUTO/YOLO presets and budget enforcement: **not implemented yet**.
