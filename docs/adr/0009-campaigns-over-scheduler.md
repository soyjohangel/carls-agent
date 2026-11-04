# ADR 0009 — Campaigns as admission control over the existing scheduler

Status: accepted (Phase 3.1 slice). Date: 2026-11-04.

## Context

Phase 3 introduces specialized agents (coordinator, worker, reviewer, integrator).
The tempting implementation is a new orchestrator with its own queue and its own
worker pool. That would duplicate the daemon, the task database, the lease
protocol and the permission system, and every one of those duplicates would need
its own recovery story.

Phase 2 already provides: a single-writer daemon, a SQLite task queue with
dependency edges and cycle rejection, epoch-fenced leases with heartbeat and
expiry, retry/backoff classification, and a central policy engine.

## Decision

**Campaigns add admission control on top of the existing scheduler. They do not
replace any part of it.**

1. **Specialists are ordinary `tasks` rows.** `campaign_tasks` records only
   membership, role, delegation depth and the validated `TaskSpec`. There is no
   second queue.
2. **Concurrency is counted from the `leases` table**, filtered to live leases
   (`released_at IS NULL AND expires_at > now`). This is the single most important
   choice in this ADR: because the count is derived from persisted state, a
   restarted daemon sees exactly the same occupancy. An in-memory counter would
   silently reset to zero on restart and let a campaign exceed its cap.
3. **Two caps.** Per campaign, at most 3 specialists; plus a global specialist cap
   across campaigns. The scheduler's own `maxConcurrentWorkers` remains a hard
   ceiling underneath both.
4. **Descendants share the campaign budget** because they carry the same
   `campaign_id`. Delegation depth is bounded by `campaigns.max_depth`, so
   recursion cannot grow without limit.
5. **Deferral is not a queue.** When a cap is reached, `admit()` returns null and
   the task stays `pending` in the ordinary queue. No busy loop, no side list.
6. **The coordinator is not a fourth implementer.** `ROLE_TOOL_CEILING` gives it
   read tools only, and its effective write scope is forced empty. It cannot
   patch or execute regardless of what the run or the spec grants.
7. **Permissions intersect, never union.** `intersectPermissions()` can only
   remove authority. Glob containment is deliberately conservative: if coverage
   cannot be proven cheaply, the answer is no. `canApprove` is the literal type
   `false`. The function is pure and recomputed per check, so run-level mode
   changes propagate instead of being frozen at spawn time.
8. **Results are claims until corroborated.** `validateWorkerResult()` checks the
   shape, then cross-checks invocations, modified files and test outcomes against
   an `ExecutionEvidence` record taken from the journals. A `completed` result
   with an empty journal is rejected: a confident summary is not proof.

## Consequences

- Restart safety for concurrency comes for free from Phase 2's lease design, and
  is covered by a test that builds a fresh scheduler and registry over the same
  SQLite file.
- A worker that loses its lease is already fenced by Phase 2; campaigns add no new
  write path that could bypass fencing.
- The conservative containment rule will sometimes deny a pattern that is in fact
  covered. That is the intended direction of error: a false denial costs a
  clarification, a false grant costs a privilege escalation.
- The router is intentionally simple and signal-based, not model-driven. It is
  explainable and overridable, and it cannot be talked into a team by prompt
  content.

## Not decided here

This slice does not wire campaigns into the daemon's run loop, does not add a CLI
surface for them, and does not exercise a real multi-model team. Admission,
contracts, routing, permission intersection and result validation are implemented
and tested deterministically; end-to-end campaign execution with live models
remains unverified and belongs to later 3.1 work.
