# ADR 0004 — Task queue, lease fencing, retries and loop detection (subphase 2.2)

Date: 2026-11-04. Status: accepted.

## Context

After 2.1 the daemon owned the loop, but admission was implicit: every request launched execution immediately. There was no durable queue, no way to stop a worker that had lost ownership from writing results, no retry policy for provider failures, and nothing prevented a model from repeating the same tool call until the budget was gone.

## Decision

### Queue and admission
1. **`packages/scheduler` owns admission.** Tasks live in the `tasks` table added in migration 002. The daemon enqueues a run and drains the queue under a concurrency limit; it no longer launches directly.
2. **One worker by default, hard cap of three.** `maxConcurrentWorkers` is validated in `[1,3]`; more than one is reserved for Phase 3. The limit is enforced by counting unexpired leases, not by an in-memory counter, so it survives a restart.
3. **Acyclic dependencies.** `depend(a,b)` walks the existing graph and rejects any edge that would create a cycle, inside the same transaction that writes it. The schema also rejects self-dependency.
4. **Priority plus round-robin fairness.** Ready tasks are ordered by priority within a run; selection rotates across runs so a busy run cannot starve others.

### Leases and fencing
5. **Every claim issues a monotonically increasing `epoch` per task.** `UNIQUE(task_id, epoch)` makes the sequence explicit in storage.
6. **All worker writes are fenced.** `complete` and `fail` run inside `leases.fenced(lease, write)`, which asserts the lease is still current *in the same short transaction as the write*. A worker cannot pass the check and then lose the lease before writing.
7. **Heartbeat with expiry.** A daemon heartbeats each active lease every 5 s. `reapExpired()` releases expired leases and returns their tasks to `pending`, so a new worker takes over at a higher epoch.

### Retries
8. **Three-way classification.** Transient (network codes, 408, 429, 5xx) retries; permanent (other 4xx, policy denial, invalid arguments) fails immediately; ambiguous (unknown external effect, unrecognised failure) blocks for human review and is never retried automatically. Unknown is not treated as retryable.
9. **Exponential backoff with full jitter**, capped, with `Retry-After` honoured as a *floor* bounded by `maxRetryAfterMs` so a hostile header cannot park a worker forever. Backoff is a pure function tested with a simulated clock and injected RNG.
10. **Provider errors carry structure.** `ProviderHttpError` exposes `status` and parsed `retryAfterMs` while still withholding the response body for privacy. The engine emits `provider.retrying` with attempt and delay, and renews its run claim while waiting.
11. **Attempt cap.** `max_attempts` defaults to 3; exhausting it fails the task rather than retrying forever.

### Loop detection
12. **Derived from durable history, not memory.** The engine counts prior completed/failed invocations with the same tool name and the same normalized-argument digest. Reaching the limit pauses the run with a recorded reason.
    This was a correction: the first implementation kept counters in memory, and a test showed that a loop spanning `resume` calls was never detected because counters reset on each execution.
13. **No-progress window.** A separate idle detector pauses a run that makes no observable state change within a configurable window. Real tool effects reset it.
14. **Pause, not silent continuation.** Both signals transition the run to `paused` with a reason and write a checkpoint, so the operator decides whether to continue.

## Alternatives considered

- **In-memory counters for loop detection.** Rejected after testing: resets on resume and on restart, so the exact case that matters was missed.
- **Retry every failure.** Rejected: replaying an unknown external effect can duplicate it. Ambiguous failures must block.
- **Trust `Retry-After` unbounded.** Rejected: a provider (or an attacker controlling a proxy) could stall a worker for a day.
- **Fencing check outside the write transaction.** Rejected: the lease could expire between check and write, which is precisely the race fencing exists to prevent.
- **Advisory locks instead of epochs.** Rejected: an advisory lock cannot invalidate a write from a worker that already believes it owns the task.

## Consequences

- A stale worker provably cannot complete or fail a task; tests assert `LeaseLostError` on every write path.
- Provider rate limiting is now survivable without operator intervention, and the retry is visible in the event log.
- Looping runs stop early with a reason instead of exhausting the budget.
- The queue is observable at `GET /v1/tasks` (state, attempts, dependencies, active workers, limit).
- Still not implemented: multi-worker execution beyond the enforced cap, cross-run global fairness weighting, and task-level cancellation of in-flight OS processes (that is 2.3).
