# ADR 0011 — Evidence contracts, review handoff and per-child budgets (Phase 3.1d)

- Status: accepted
- Date: 2026-11-04
- Supersedes: parts of ADR 0009 (`commandsRun.invocationId`) and extends ADR 0010
- Related: ADR 0006 (effect journal), ADR 0008 (budgets), ADR 0009 (campaigns), ADR 0010 (campaign runtime)

## Context

3.1c gated child settlement on journalled evidence, but three holes remained that
made the gate either unusable by a real model or bypassable by convention.

1. **The model was asked for an identifier it cannot know.** `WorkerResult.commandsRun[]`
   required `invocationId`, an internal journal primary key that is never shown to
   the model, and an `argumentDigest` the model cannot compute. A compliant worker
   could only guess, so every honest report was rejected as `unverified-invocation`.
   The gate was correct but the contract was unfulfillable.
2. **Integration was a matter of arrival order.** Nothing forced a reviewer's
   verdict to exist before an integrator started. Two tasks could run in either
   order and the campaign would still complete, so "reviewed" was a convention,
   not a precondition.
3. **The budget was campaign-wide only.** One child could spend the whole
   allowance and starve its siblings. The campaign paused, but the reason did not
   identify which child exhausted what, and the siblings had no protected share.

## Decision

### 1. Claim by `callId`, resolve to the journal explicitly

`commandsRun[].callId` replaces `invocationId`. `callId` is the identifier the
model itself chose when it emitted the tool call and the only one it can honestly
know. `argumentDigest` becomes optional: the engine computes digests, the model
does not, so requiring one invited fabrication.

`ExecutionEvidence.invocations: number` becomes
`calls: { callId, invocationId, tool, state }[]`, collected from **every** journalled
call, including `proposed` and `denied`. This lets the gate distinguish two
different failures instead of collapsing them:

| Situation | Reason code |
| --- | --- |
| The claimed `callId` was never journalled | `unverified-invocation` |
| It was journalled but never executed (`proposed`/`denied`) | `denied-invocation` |
| The same `callId` is claimed twice | `duplicate-command-claim` |
| The claimed tool is not the journalled tool | `tool-mismatch` |

Executed states are `started | completed | failed | unknown`. `unknown` counts as
executed because the effect journal, not the model, owns that ambiguity (ADR 0006);
it is not a licence to claim success, and `modifiedFiles` still requires a
`fs.patch` that **completed** with a recorded `effects.path`.

**Read compatibility.** Results already persisted with `invocationId` are migrated
on read by `normalizeWorkerResult`, which resolves the legacy internal id through
the journal's `invocationId → callId` mapping. A legacy id that resolves is accepted
and counted as migrated; one that does not resolve is carried through unchanged
and then rejected by the normal gate. Nothing is silently upgraded.

**Per-test claims stay unverifiable.** The journal attests one canonical validation
name (`validation`), never individual test names. `tests: ["adds two numbers"]`
is still rejected as `unverified-test`. This check was **not** relaxed to make any
case pass.

### 2. Integration requires a persisted favourable verdict

New table `review_verdicts` (migration `006`), one row per target task
(`UNIQUE(target_task_id)`), holding `decision`, `evidenceReviewed`, `criterion`,
`summary`, `reviewer_task_id`, `reviewer_run_id`, `author`, `created_at`.

`ReviewRegistry.canIntegrate(campaignId, integratorTaskId)` is consulted by
`CampaignRegistry.admit` whenever the candidate's role is `integrator`. It requires
all of the following, and returns a reason list otherwise:

- the candidate really is an `integrator`;
- it depends on at least one `worker` task;
- **every** such worker dependency has a persisted `approve` verdict;
- the verdict's authoring task and run are **not** the integrator's task or run.

A missing verdict makes `admit` return `null`: the campaign **waits**. It does not
advance by default, and waiting is not an error state. A `reject` verdict blocks
indefinitely until a new review supersedes it. A re-review replaces the row, so the
current verdict is always explicit rather than accumulated.

Roles stay distinct even on one machine because the guarantee is structural, not
network-based: the reviewer's permission ceiling denies `fs.patch`, so a reviewer
cannot integrate by itself, and `recordVerdict` refuses a non-reviewer author, a
self-review, and a coordinator target. The reviewer's `WorkerResult.output` must
itself parse as a verdict, so a reviewer that returns prose fails the 3.1c gate and
is never recorded.

### 3. Each child gets a bounded share the engine enforces

`deriveChildBudget(campaignBudget, childCount)` divides each finite dimension by
**floor** division, so `n * floor(L / n) <= L` holds for every dimension and the
aggregate can never be oversubscribed. Unlimited campaign dimensions still yield a
bounded child cap (`maxTurns 12`, `maxToolCalls 40`, `maxDurationMs 600000`,
`maxReportedTokens 200000`). If a portion would be less than one unit the split is
**refused** with `BudgetShareError` and the campaign fails visibly, rather than
quietly handing every child the full allowance. `maxTurns` is not a campaign
dimension and is always capped per child.

The share is passed as the child run's **own engine budget**. Exhaustion therefore
pauses that child through the existing Phase 2 budget machinery — orchestration
does not invent a second enforcement path and siblings keep their allowance. The
share is persisted in `campaign_tasks.child_budget` at materialization, so a later
campaign budget increase cannot retroactively enlarge an existing child's share,
and a restart re-reads the same number. When a child pauses on exhaustion the
campaign records `{ taskId, reason, at }` once in `campaigns.budget_notes`.

## Consequences

- A model can now satisfy the evidence contract without knowing internal ids, and
  the gate got stricter at the same time (denied, duplicate and mismatched claims
  are now distinguishable rejections instead of accidental passes).
- "Reviewed" is a precondition enforced at admission, not a wave-ordering habit.
  The cost is that a campaign with no working reviewer waits forever; that is the
  intended failure mode and is surfaced as a pending integrator.
- Budget starvation between siblings is prevented, at the cost of a coarser
  granularity: floor division leaves up to `n-1` units unallocated, and a campaign
  budget too small for its child count is refused outright.
- Migration `006` is additive; existing databases keep their rows. `005` verdicts in
  `campaign_tasks.validation` are untouched and remain the 3.1c gate's record.

## Alternatives rejected

- **Keep `invocationId` and expose it to the model.** Rejected: it leaks an internal
  key into the prompt and still breaks on any result persisted before the change.
- **Let the integrator run and check the verdict at settlement.** Rejected: work
  would already have been applied by the time the check ran.
- **Trust wave ordering as the review barrier.** Rejected: it is exactly the
  convention this slice removes.
- **Proportional or weighted shares.** Deferred: equal floor division is auditable
  and its invariant is provable in one line. Weighting needs a policy for who
  chooses weights, which is not decided here.

## Verification

See `docs/evidence/phase3-3.1d.md` for the acceptance matrix, test counts and gate
logs. Real multi-model team behaviour remains **unverified**: these tests use a
scripted provider and prove the coordination contract, not model quality.
