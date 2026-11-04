# Phase 3.1d — Evidence contracts and integration handoff

- Subphase: **3.1d** (contracts de evidencia y traspaso a integración)
- Base commit: `237cb58` (3.1c merged, PR #12)
- Host: **Host A only** — Debian 13, 2 CPUs / 1982 MiB, Node 24.22.2, pnpm 12.16.1,
  bubblewrap 0.12.0. Host B remains excluded from Phase 3 (its sandbox cannot mount
  `/proc`), so nothing here was executed there.
- Decision record: `docs/adr/0011-evidence-contracts-and-review-handoff.md`

## Scope actually delivered

1. `commandsRun[].callId` replaces the internal `invocationId`, with explicit read
   migration of already-persisted results.
2. Reviewer → integrator handoff gated on a **persisted favourable verdict**.
3. **Per-child budget shares** derived from the campaign budget and enforced by the
   engine on the child's own run.

## Acceptance matrix

Every row below is backed by a named, executed test. No row rests on a skipped
test, a binary/version probe, or a synthetic measurement.

### 1. `callId` evidence contract

| Requirement | Test | Where | Result |
| --- | --- | --- | --- |
| A valid `callId` is accepted | `a command citing a valid callId is accepted` | `tests/unit/orchestration.test.ts` | PASS |
| A nonexistent `callId` is rejected | `an invented callId is rejected` → `unverified-invocation` | same | PASS |
| A **denied** `callId` is not work performed | `a callId that was DENIED is not work performed` → `denied-invocation` | same | PASS |
| A proposed-but-never-executed `callId` is rejected | `a callId proposed but never executed is rejected too` | same | PASS |
| A **duplicated** `callId` is rejected, not counted twice | `a duplicated callId claim is rejected, not counted twice` → `duplicate-command-claim` | same | PASS |
| Claiming a different tool than the journal recorded is rejected | `claiming a different tool than the journal recorded is rejected` → `tool-mismatch` | same | PASS |
| Persisted legacy `invocationId` results still resolve | `a legacy result citing invocationId is migrated to callId and accepted` | same | PASS |
| An unresolvable legacy id is never silently accepted | `an unresolvable legacy invocationId is rejected, never silently accepted` | same | PASS |
| **Per-test-name claims stay unverifiable** | `individual test names remain unverifiable and are still rejected` | same | PASS |
| The journal attests one canonical validation only | `the journal attests one canonical validation, not invented per-test names` | `tests/unit/evidence.test.ts` | PASS |
| An empty journal cannot corroborate a `completed` claim | `an empty journal produces empty evidence…` | same | PASS |
| External content cannot change role or task identity | `external content cannot change the role or the task identity` | `tests/unit/orchestration.test.ts` | PASS |

The per-test check was **not** relaxed. `argumentDigest` became optional because the
engine computes it and the model cannot; requiring it invited fabrication.

### 2. Reviewer → integrator handoff

| Requirement | Test | Where | Result |
| --- | --- | --- | --- |
| Integration without a verdict is refused | `integration without a verdict is refused and the integrator is not admitted` | `tests/unit/handoff.test.ts` | PASS |
| A negative verdict blocks integration | `a negative verdict blocks integration` | same | PASS |
| A favourable verdict from a **distinct** reviewer is accepted | `a favourable verdict from a DIFFERENT reviewer allows integration` | same | PASS |
| Only a reviewer may author a verdict | `only a reviewer may author a verdict` | same | PASS |
| A reviewer may not review its own task | `a reviewer may not review its own task` | same | PASS |
| The integrator cannot rely on a self-authored verdict | `the integrator cannot rely on a verdict it authored itself` | same | PASS |
| The reviewer cannot integrate by itself | `the reviewer role cannot patch, so it cannot integrate by itself` | same | PASS |
| A verdict survives restart and still gates | `a verdict survives restart and still gates integration` | same | PASS |
| Re-review supersedes explicitly | `a re-review supersedes the previous verdict explicitly` | same | PASS |
| End-to-end: favourable verdict ⇒ integrator runs, campaign completes | `a favourable verdict lets the integrator run and the campaign completes` | `tests/integration/campaigns.test.ts` | PASS |
| End-to-end: negative verdict ⇒ integrator stays `pending` | `a negative verdict blocks the integrator: it never runs` | same | PASS |
| End-to-end: reviewer with no verdict ⇒ nothing integrates | `a reviewer that produces no verdict is not accepted, and nothing integrates` | same | PASS |

The verdict carries `evidenceReviewed`, `criterion`, `author`
(`reviewer:<taskId>`), `reviewerTaskId`, `reviewerRunId` and `createdAt`, and is
exposed on the campaign view as `reviews`. **A missing verdict makes the campaign
wait**: `admit()` returns `null` and the integrator stays `pending`. It is not
promoted by arrival order or by a timeout.

### 3. Per-child budget

| Requirement | Test | Where | Result |
| --- | --- | --- | --- |
| Shares are bounded and never oversubscribe the campaign | `shares are bounded and their sum never exceeds the campaign budget` | `tests/unit/handoff.test.ts` | PASS |
| Floor division holds when the limit does not divide evenly | `floor division keeps the invariant when the limit does not divide evenly` | same | PASS |
| Too small to split ⇒ refused, not oversubscribed | `a budget too small to give every child one unit is refused, not oversubscribed` | same | PASS |
| Unlimited campaign dimension still yields a bounded child | `an unlimited campaign dimension still yields a bounded child cap` | same | PASS |
| A share never exceeds the conservative default cap | `a share is never larger than the conservative default cap` | same | PASS |
| **A child exhausting its share does not affect its siblings** | `a child exhausting its share does not consume its siblings allowance` | same | PASS |
| Aggregate consumption stays capped by the campaign budget | `aggregate consumption across children is still capped by the campaign budget` | same | PASS |
| **Restart preserves recorded consumption** | `restart preserves recorded consumption` | same | PASS |
| The persisted share survives restart and is not re-derived larger | `the persisted share survives restart and is not re-derived larger` | same | PASS |
| End-to-end: the engine received the share as the child's own budget | `each child receives a bounded share and the shares sum within the campaign budget` | `tests/integration/campaigns.test.ts` | PASS |
| End-to-end: an unsplittable budget fails visibly | `a campaign budget too small for its children fails visibly instead of oversubscribing` | same | PASS |

The end-to-end test asserts `run.budget.maxToolCalls === task.childBudget.maxToolCalls`,
so enforcement is demonstrably the **existing engine's**, not a second orchestration
path. Exhaustion pauses that child; the campaign records `{taskId, reason, at}` in
`budgetNotes`.

## Gates executed on this host

| Gate | Command | Result |
| --- | --- | --- |
| Lint | `pnpm lint` | **PASS** (0 errors, 0 warnings) |
| Types | `pnpm typecheck` | **PASS** (source + tests) |
| Full suite | `pnpm test` (host lock held) | **226 / 226 PASS**, 25 files, 74.22 s |
| Acceptance | `pnpm acceptance:all` (host lock held) | **124 PASS / 0 FAIL / 0 SKIP** — no regression vs 3.1c |
| Clean checkout | `bash scripts/verify-clean.sh` | see the `verify-clean-*.log` committed with this slice |

Raw logs: `docs/evidence/phase3-3.1d-suite.log`,
`docs/evidence/phase3-3.1d-acceptance-all.log`.

Test count moved **195 → 226** (+31): 18 in `tests/unit/handoff.test.ts`, 8 new
`callId`/legacy/duplicate/denied/mismatch cases, and 5 new daemon integration cases.

## Incidents and corrections during this slice

Recorded because they changed the work, not to pad the report.

1. ~~**Migration `006` was not in `dist`, so the daemon ran an older schema.**~~
   **RETRACTED (see the pre-soak correction below).** This attribution was wrong.
   `Database.migrate()` used `new URL('../migrations/', import.meta.url)`, which
   resolves to `packages/storage/migrations/` from **both** `src/database.ts` and
   `dist/database.js`. The daemon therefore always read the source migrations and
   had applied `006` all along. The real cause of those failures was item 3 (the
   role-parsing helper). The `dist/migrations` copy was never read by anything.
2. **Four pre-existing integration tests broke, correctly.** The default fixture plan
   contains a reviewer, and a reviewer that emits no verdict is now rejected. The
   fixture was fixed to produce a role-appropriate verdict. **No production check was
   weakened.**
3. **The test helper misread the role.** It searched the system message, but the
   daemon puts the reporting contract in the first **user** message, and the prose
   contains the word "worker" for every role. It now reads the explicit
   `"role":"…"` field. This cost several diagnostic cycles before the real message
   was inspected instead of assumed.
4. **A self-approval test set up its scenario in the wrong order** (it changed the
   run id *after* recording the verdict). Corrected to establish the shared run
   before recording, which is the case the guard exists for.

No out-of-memory incident occurred in this slice; available memory stayed above
1300 MiB and the heavy gates were serialized by the host lock.

## Explicitly NOT done

- **The 2-hour soak was not started.** It runs afterwards, exclusively, on the
  resulting `main` commit. No soak result is claimed here.
- 3.2–3.6 and Phase 4 were not started.
- **No live model was used.** All orchestration tests use a scripted provider. They
  prove the coordination contract, **not** the quality of a real model team. Real
  multi-model orchestration remains **unverified**.
- The ShareLLM key remains **unrotated** (operator pending) and was **not used** in
  this slice. This is an open exception, not a closed item.
- Still open from 3.1c: no `campaignId` on events, no aggregated campaign stream, no
  state projection/ETag, no retention policy, unquantified SSE reconnect loss, no
  error-code catalogue. A real model returning invalid JSON still fails the campaign
  instead of retrying.
- Floor division leaves up to `n-1` units unallocated per dimension, and shares are
  equal rather than weighted. Weighted allocation needs a policy for who chooses
  weights and was deliberately deferred.

## Pre-soak correction: the migration copy was dead weight (retraction)

While preparing the exclusive Phase 3 soak, the artifact audit required before
measuring found that the claim in "Incidents" item 1 was **false**, and that a real
packaging defect was hiding behind it.

**What was verified.** Both paths collapse onto the source tree:

```
from packages/storage/dist/database.js  ../migrations/ -> packages/storage/migrations/
from packages/storage/src/database.ts   ../migrations/ -> packages/storage/migrations/
```

Confirmed empirically by removing `006` from `dist/migrations`: the daemon still
applied all six migrations, because it was never reading that directory.

**Why it mattered anyway.** `packages/storage/package.json` declares
`"files": ["dist"]`. A published or installed package ships `dist/migrations` but
**not** `packages/storage/migrations`, so the old expression would find no
migrations at all outside the monorepo. The copy existed to make the package
shippable, and the resolution ignored it.

**Fix.** `migrationsDirectory()` now prefers `./migrations/` (next to the running
module, i.e. `dist/migrations` when built) and falls back to `../migrations/` only
when running unbuilt, which is how the source-imported tests run. A missing or
empty directory raises instead of yielding a silently empty schema.

**Proof the guard now bites.** With `006` removed from `dist/migrations`:
- before the fix: `tests/integration/dist-daemon.test.ts` → 5/5 PASS (blind);
- after the fix: **4 of 5 FAIL**;
- after `pnpm build` restores it: **18/18 PASS** across the artifact and dist suites.

**Honest consequence for the 3.1d report.** The 3.1d gates and counts stand — they
were measured on the code as committed — but one causal explanation in that report
was wrong and is retracted above. No test was weakened to accommodate it.
