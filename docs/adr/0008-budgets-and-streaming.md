# ADR 0008 — Budgets, cost honesty and attach/detach (subphase 2.6)

Date: 2026-11-04. Status: accepted.

## Context

Phase 1 enforced three limits with ad-hoc `if` checks that **blocked** the run, mixed nothing about cost, and had no ledger. Phase 2 requires per-run/task accounting across six dimensions, an explicit estimated-versus-reported distinction, honest unknown cost, pause-and-resume on exhaustion, and a streaming contract where a disconnected or slow client cannot harm the run.

## Decision

### Accounting
1. **`budget_ledger` is append-only.** Every row records `kind`, `quantity`, `source`, optional `model` and optional `cost_usd`. Sources are `provider-reported`, `estimated` or `measured`, and they are aggregated into **separate buckets** — never summed into one indistinguishable number.
2. **Six dimensions**: turns, tool calls, wall time, reported tokens, processes, disk bytes. Process count is read from the `processes` table rather than duplicated into the ledger, because the migration's `CHECK` constraint defines the ledger kinds and a process already has an authoritative record.
3. **Unknown cost is `null`, never `0`.** `cost()` returns `costKnown: false` if any token row lacks a price, or if there are no token rows. The API adds an explicit note: *"Cost UNKNOWN: no price is configured for this model. Unknown is not zero."* A partially priced run stays unknown rather than reporting a misleadingly low number.
4. **Nothing is invented.** If the provider does not report usage, no estimated token row is written. Estimates are possible in the schema but the engine does not fabricate them.

### Exhaustion
5. **Exhaustion PAUSES; it does not block or fail.** One `checkBudget()` gate replaces the three former ad-hoc checks. It transitions the run to `paused`, emits `budget.exhausted` with the dimension and numbers, and writes a checkpoint. The reason tells the operator to raise the limit and resume.
6. **Warning threshold** defaults to 80 % of a limit and fires **once per dimension per run**, so a long run does not flood the log. Raising a limit clears the warned set, because the warning may legitimately apply again.
7. **Unlimited is not zero.** A dimension with no configured limit reports `state: 'unlimited'` and `limit: null`, distinct from a zero limit.
8. **Increases are operator-only and monotonic.** `increaseBudget` rejects `model`/`engine`/empty actors, requires a reason, and refuses any value that is not strictly greater than the current limit. Over HTTP it also requires the local token. The daemon re-enqueues a paused run after an increase.

### Attach/detach
9. **The run belongs to the daemon, not the connection.** Closing an SSE stream never cancels a run. Verified against a real daemon.
10. **Snapshot then ordered events.** A new stream receives a snapshot followed by events with monotonic ids; `Last-Event-ID` (or `?after=`) resumes from a cursor. Reconnect was verified to produce **zero duplicates and zero loss** against the durable event history.
11. **Backpressure by disconnection, not by blocking.** A slow consumer is bounded and eventually disconnected; it never stalls the daemon or another client. Verified with a deliberately throttled reader while a second client streamed normally and `/v1/health` answered in single-digit milliseconds.
12. **Steer is not cancel.** `steer` records an operator instruction and emits `run.steered`, leaving state and `controlRequest` untouched. `cancel` remains a separate explicit command. The model cannot steer.

## Alternatives considered

- **Block on exhaustion (Phase 1 behaviour).** Rejected: a budget is an operator-tunable resource, not a safety violation. Pausing allows a clean increase-and-resume; blocking implied review of a fault that did not occur.
- **Report `costUsd: 0` when pricing is unknown.** Rejected: it reads as "free" and would silently understate spend.
- **Sum estimated and reported tokens.** Rejected: it destroys the only signal that tells an operator whether a number came from the provider.
- **Add `processes` to the ledger `CHECK`.** Rejected: it would need a table rewrite migration for data that already has an authoritative home.
- **Buffer unboundedly for a slow client.** Rejected: one slow reader could exhaust daemon memory. Bounded queue plus disconnect keeps the run safe.
- **Treat stream closure as cancellation.** Rejected explicitly by the specification; detach is the point of the daemon.

## Consequences

- Verified: pause on exhaustion, operator increase, and continued execution of the same run; warning emitted once per dimension; unknown cost surfaced as null with a note; a decrease and an unauthenticated increase both refused.
- Verified against a real daemon: snapshot + ordered ids, reconnect with no duplicates and no loss, stream closure not cancelling, slow client non-blocking (health 8 ms while throttled), steer distinct from cancel.
- The CLI gained `budget` and `steer`, and its `mode` validation was corrected — it still rejected `plan`/`auto`/`yolo` after 2.5, which this subphase found and fixed.
- Still not implemented: per-task (as opposed to per-run) limit enforcement, model price tables, disk quotas enforced against the filesystem, and cost-based pause thresholds.
