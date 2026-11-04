# Evidence — subphase 2.2 (scheduler, leases and retries)

- **Date (UTC):** 2026-11-04
- **Commit:** `363be4de7a0f2effab1071475dd3e9260411bd67`
- **Branch:** `phase-2/2.2-scheduler`
- **Environment:** Debian GNU/Linux 13 (trixie), Linux 6.1.189+ x86_64, Intel Xeon @ 2.60GHz, 1.9 GiB RAM, Node v24.22.2, pnpm 12.16.1, bubblewrap 0.12.0, ripgrep 14.1.1, util-linux 2.41.5.

Results apply to this environment only.

## Clean-clone gate

Command: `bash scripts/verify-clean.sh --log-dir docs/evidence`
Raw log: `docs/evidence/verify-clean-363be4d-20261104T150142Z.log`

**Result: PASS**, duration 61 seconds. Pristine clone, frozen install, lint, typecheck, tests, build, smoke, and a clean worktree afterwards. Local gate, **not** independent remote CI.

Test totals: **15 files, 77 tests passed.**

## Acceptance tests for 2.2

### Lease loss and takeover — `tests/unit/scheduler.test.ts`
- **"a worker that lost its lease cannot write results; the new worker can"**: worker A claims at epoch 1, stops heartbeating, the simulated clock advances past the TTL, the lease is reaped, worker B claims at epoch 2. Every stale write path throws `LeaseLostError` — `complete`, `fail`, `heartbeat`, and a raw fenced `UPDATE`. The task remains `running` (no stale write landed). Worker B then completes normally.
- Heartbeat extends expiry and keeps the epoch stable.
- Two workers cannot hold the same task simultaneously.
- Concurrency defaults to one; a second claim returns null; `maxConcurrentWorkers: 4` is rejected as reserved for Phase 3.

### Dependency graph
- **Circular dependency rejected**: `a→b`, `b→c`, then `c→a` throws `CycleError` and writes no edge; self-dependency also rejected.
- A task becomes ready only after every dependency is `completed`.
- Priority orders within a run; selection rotates across runs.

### Backoff with a simulated clock
- Exponential growth 100→200→400 ms, capped at 1000 ms.
- Full jitter stays within `[0, computed]`; equal jitter within `[computed/2, computed]`, checked at samples 0, 0.25, 0.5, 0.999 with an injected RNG.
- `Retry-After` parsed as delta-seconds and as an HTTP date; honoured as a floor (5000 ms) and bounded against a hostile 86 400 000 ms header (capped to 10 000 ms).
- Transient failure → `retry` with `not_before` set and the task hidden from `ready()` until the delay elapses; permanent → `failed`; external/ambiguous → `blocked` and never ready again until an explicit `resumeBlocked`.
- Attempt cap: dispositions were exactly `['retry','retry','failed']` with `attempts = 3`.

### Loop and no-progress detection
- Identical normalized calls detected at the configured limit.
- A real state change resets counters.
- Idle beyond the window reports `no-progress`; explicit progress clears it.

## Provider fault injection — real local HTTP server

`tests/integration/provider-retry.test.ts` starts a real `node:http` server on 127.0.0.1 and injects a **test-only** transport (the production HTTPS/DNS-pinning transport is unchanged and separately tested).

| Test | Result |
|---|---|
| 429 exposes status and `Retry-After: 2` → 2000 ms; response body not leaked | PASS |
| 503 reported as retryable status | PASS |
| 401 reported as permanent | PASS |
| engine retries two transient failures (429 then 503), emits two `provider.retrying` events, first delay ≥ 1000 ms, then completes the turn | PASS |
| permanent 401 blocks with exactly one provider call and zero retries; `blockReason` contains `permanent` | PASS |
| repeated identical tool calls pause the run with `identical normalized arguments`, before the tool budget is exhausted | PASS |

The providers used for the engine-level tests are the labelled `ScriptedProvider` test double and an inline failing double, both under `tests/`. **No live model was contacted.**

## Defect found and fixed during this subphase

The first loop-detection implementation kept counters in memory. The integration test showed the run reached `blocked` (budget) instead of `paused`, because counters reset on every `resume`. Detection was rewritten to derive repetition from **durable invocation history** (same tool name plus same normalized-argument digest), so a loop spanning resumes or a daemon restart is caught. The test now passes and asserts the pause reason.

## Acceptance for 2.2

| Requirement | Status | Evidence |
|---|---|---|
| Persistent queue with acyclic dependencies; cycles rejected | Met | dependency tests |
| Priority and fairness across runs; configurable concurrency, one by default | Met | fairness + concurrency tests |
| Lease with heartbeat, expiry and increasing epoch (fencing token) | Met | lease tests |
| Worker cannot complete a task whose lease it lost | Met | `LeaseLostError` on all write paths |
| Retries with exponential backoff + jitter, attempt cap, classification | Met | backoff and disposition tests |
| `Retry-After` respected | Met | bounded-floor test |
| Loop detection and no-progress detection pause with a reason | Met | unit + engine integration tests |
| Real pause/cancel/resume with durable state | Met | existing recovery suite plus queue integration |
| Provider 429 / 5xx via a local test server | Met | fault-injection suite |

## Explicitly not verified in 2.2
- Live provider integration (no credentials).
- Independent remote CI (account-level restriction).
- macOS and Windows.
- Multi-worker execution above one; the cap of three is enforced but not exercised.
- Soak/endurance beyond seconds.
- Process supervision, orphan reconciliation, effect-journal recovery states, PLAN/AUTO/YOLO and budget enforcement: **not implemented yet**.
