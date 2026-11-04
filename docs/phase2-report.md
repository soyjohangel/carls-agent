# CARLS Agent — Phase 2 final report

Date: 2026-11-04. Repository: `carlscodev/carls-agent` (**private**).

This report states what was built, what was actually executed, and what remains unverified. Every number below comes from a command that ran; raw logs are referenced. Nothing here is a projection.

---

## 1. Status

**Phase 2 subphases 2.0 → 2.6 are implemented, verified locally and merged to `main`.** Phase 3 was not started.

| Subphase | Scope | PR | Merge commit | Status |
|---|---|---|---|---|
| 2.0 | Formal Phase 1 closure, reproducibility gate | [#2](https://github.com/carlscodev/carls-agent/pull/2) | `7cd4222` | Merged |
| 2.1 | Daemon owns loop + all SQLite writes; local API; CLI is a client | [#3](https://github.com/carlscodev/carls-agent/pull/3) | `b224108` | Merged |
| 2.2 | Durable queue, lease fencing, retries, loop detection | [#4](https://github.com/carlscodev/carls-agent/pull/4) | `b4d1e24` | Merged |
| 2.3 | Identity-checked process supervision, orphans, output artifacts | [#5](https://github.com/carlscodev/carls-agent/pull/5) | `58cfed7` | Merged |
| 2.4 | Effect journal, evidence-only recovery, no replay | [#6](https://github.com/carlscodev/carls-agent/pull/6) | `62ee05b` | Merged |
| 2.5 | PLAN/AUTO/YOLO presets, precedence, resumable approvals | [#7](https://github.com/carlscodev/carls-agent/pull/7) | `553a2f8` | Merged |
| 2.6 | Budget ledger, honest unknown cost, attach/detach | [#8](https://github.com/carlscodev/carls-agent/pull/8) | `d138055` | Merged |

Phase 1 shipped earlier via [#1](https://github.com/carlscodev/carls-agent/pull/1) (`c884316`). One branch and one PR per subphase; no force-push was used; no destructive operation was performed without authorization.

---

## 2. Architectural decisions

Eight ADRs record decisions **and rejected alternatives**:

| ADR | Decision |
|---|---|
| `0001-phase1-architecture.md` | Headless engine authority; clients send commands and read events |
| `0002-reproducibility-and-pinning.md` | Exact runtime pins, clean-clone gate, live tests opt-in |
| `0003-daemon-and-storage.md` | Daemon is the single logical writer; WAL + `FULL`; loopback + mandatory token; `UnconfiguredProvider` |
| `0004-scheduler-leases-retries.md` | Monotonic lease epochs, fencing inside the write transaction, three-way retry classification, durable loop detection |
| `0005-process-supervision.md` | Identity before signalling, group termination, exit **and** stream closure, disk spool separate from context limit |
| `0006-effect-journal.md` | `started`+key before effect, `confirmed` after observation; **no exactly-once claim** |
| `0007-modes-and-approvals.md` | Modes as data; one precedence function; mode change supersedes pending approvals |
| `0008-budgets-and-streaming.md` | Separate estimated/reported buckets; unknown cost is `null`; exhaustion pauses; slow clients bounded |

### The decisions that most shaped the system

- **The daemon owns the loop and every SQLite write.** The CLI has no storage or core dependency. A run outlives its client.
- **Fencing, not advisory locks.** A worker that lost its lease cannot record results, because the ownership assertion and the write share one short transaction.
- **No exactly-once promise.** The guarantee is narrower and checkable: a *confirmed* effect is never executed twice, and an *unprovable* effect is never retried automatically.
- **Isolation is verified, never assumed** (see §6 — this was corrected during Phase 2 delivery).
- **Unknown cost is `null`, never `0`.**

---

## 3. Files

38 TypeScript source files across `packages/` and `apps/`. Principal additions in Phase 2:

```
apps/daemon/src/{lock,server,runtime,endpoint,shutdown,main,client}.ts
apps/cli/src/main.ts                         rewritten as a daemon-only client
packages/scheduler/src/{leases,backoff,scheduler,loop-detector,index}.ts
packages/core/src/{effect-journal,budget}.ts  agent-loop.ts extended
packages/tools/src/process/{identity,supervisor,reconcile}.ts
packages/policy/src/presets.ts
packages/contracts/src/api.ts                versioned HTTP/SSE contract
packages/storage/migrations/002_phase2_daemon.sql
packages/sandbox/src/index.ts                real capability probe + output spool
scripts/acceptance-{daemon,processes,effects,modes,budgets}.mjs
scripts/soak.mjs
```

---

## 4. Exact commands

```bash
# Gates
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm smoke
pnpm verify                 # runtime check + build + lint + typecheck + test + smoke
pnpm verify:clean           # pristine clone, frozen install, all gates, clean worktree

# Real-process acceptance (no credentials, no live model)
pnpm acceptance:daemon      # 2.1
pnpm acceptance:processes   # 2.3
pnpm acceptance:effects     # 2.4 — real SIGKILL
pnpm acceptance:modes       # 2.5 — real SIGKILL
pnpm acceptance:budgets     # 2.6
pnpm acceptance:all         # all five in sequence

# Endurance
pnpm soak -- --minutes 10

# Live provider (opt-in, requires credentials)
pnpm test:live              # reports SKIPPED without credentials
```

---

## 5. Executed verification

### 5.1 Clean-clone gates (local Debian host)

| Subphase | Commit | Result | Duration | Tests |
|---|---|---|---|---|
| 2.0 | `d0eafc1` | PASS | 41 s | 11 files / 43 |
| 2.1 | `803259b` | PASS | 52 s | 13 files / 56 |
| 2.2 | `363be4d` | PASS | 61 s | 15 files / 77 |
| 2.3 | `77c4422` | PASS | 66 s | 16 files / 85 |
| 2.4 | `3c4634f` | PASS | 65 s | 17 files / 96 |
| 2.5 | `71755ec` | PASS | 71 s | 19 files / 124 |
| 2.6 | `2258d4f` | PASS | 75 s | 20 files / **134** |

Each ran in a pristine clone with a frozen install and asserted a clean worktree afterwards. Logs: `docs/evidence/verify-clean-*.log`.

**These are local gates, not independent remote CI.** GitHub Actions is disabled at account level (HTTP 422, recorded in `docs/evidence/github-ci-status.json`). That restriction was not evaded.

### 5.2 Real-process acceptance — 124 checks, 0 failures

`pnpm acceptance:all`, raw log `docs/evidence/phase2-acceptance-all.log`:

| Suite | Checks | What it proves with real OS processes |
|---|---|---|
| `acceptance:daemon` | 21 | Loopback endpoint 0600; second daemon exits 3 on lock conflict; `run --detach` survives CLI exit; durable `blocked` without a model; attach replays 16 events with no duplicates; cursor resume; 401 without token; stale lock recovered after **SIGKILL**; SIGTERM releases lock and endpoint |
| `acceptance:processes` | 28 | Crash leaves the process record active; reconciliation reaps the orphan **and its grandchild**; simulated PID reuse leaves the foreign process **unsignalled**; cancel verifies exit; refuses completion while streams are open; 8192-byte context vs **400 000-byte** full spool |
| `acceptance:effects` | 19 | **Real SIGKILL of the engine mid-validation**: `started`+key durable, lease **not stolen**, effect resolved `ambiguous`, run `blocked`, validation executed **1 → 1**, confirmed patch not re-applied, recovery needed no model |
| `acceptance:modes` | 29 | All five modes over authenticated HTTP; audited mode change with new policy revision; **401** without token; hostile `AGENTS.md` ineffective; **daemon SIGKILL + restart** with a pending approval resolved by a second client; double resolution **409** |
| `acceptance:budgets` | 27 | Snapshot + ordered SSE ids; reconnect with **zero duplicates**; stream close does not cancel; **slow client non-blocking (health 8 ms)**; unknown cost `null` + explicit note; increase/resume; decrease and unauthenticated increase refused; steer ≠ cancel |

### 5.3 Fault injection

Real `SIGKILL` was used in three places: daemon with a stale lock (2.1), engine mid-validation (2.4), daemon with a pending approval (2.5). The 2.4 fault table covers all four cut points — before `started`, after `started`, after effect before `confirmed`, after `confirmed` — plus a third-state workspace and an interrupted read.

### 5.4 Soak — bounded, and explicitly not multi-day proof

`pnpm soak -- --minutes 10`, log `docs/evidence/phase2-soak-10min.log`:

```
duration_s      : 600
iterations      : 1776
failures        : 0
runs_created    : 1776
samples         : 178
rss_first_kb    : 117004
rss_last_kb     : 169152
rss_growth_kb   : 52148
fd_first        : 28
fd_last         : 28
fd_growth       : 0
state_bytes     : 44864751
daemon_alive    : true
```

Method: repeated create → attach → abort-stream → status → health against one long-lived daemon, sampling RSS, fd count and state size every 10 iterations.

Reading: **0 failures over 1776 cycles, 0 descriptor growth, RSS plateaued** (growth is front-loaded; samples from iteration ~690 onward are flat at ~169 MB). State size grows linearly because every run persists events and artifacts — expected, and a retention policy is future work.

A second, longer soak ran on the larger host (Host B, §6): **900 s, 3198 iterations, 0 failures**, descriptors stable at 28 for 318 of 319 samples, RSS peaking at 243 MB and ending at 139 MB (GC reclaimed). Throughput was ~3.55 iterations/s versus ~2.96 on Host A. Raw log: `docs/evidence/phase2-cross-host-remote.log`.

**Neither the 10-minute nor the 15-minute soak demonstrates multi-day endurance.** No claim of "supports days" is made.

---

## 6. Second-environment verification, and a real defect it exposed

Phase 2 delivery was repeated on a second, larger host to test portability.

| | Local Debian host | instabox VM |
|---|---|---|
| Kernel | Linux 6.1.189+ | Linux 6.18.60-instabox (Firecracker) |
| CPU / RAM | Xeon 2.60 GHz / 1.9 GiB | 4 vCPU / 7.96 GiB |
| Node / pnpm | 24.22.2 / 12.16.1 | 24.22.2 / 12.16.1 (pinned identically) |
| bubblewrap | 0.12.0 | 0.12.0 |
| **Real isolation** | **Works** | **Not possible** |
| Tests | **134 passed** | **127 passed, 7 skipped, 0 failed** |
| Real-process acceptance | 124 checks, 0 failures | 77 checks, 0 failures (isolation-free suites only) |
| Soak | 600 s / 1776 iterations / 0 failures | 900 s / 3198 iterations / 0 failures |

### The defect

On the VM, `bwrap` is installed and reports a version, but the kernel refuses the namespace:

```
bwrap: Can't mount proc on /proc: Operation not permitted
```

`probe()` previously checked only platform, UID and `--version`, so it returned `available: true` and **every real validation then failed**. Eight tests failed for that reason.

### The fix

1. `probe()` now performs a **cached, real namespace construction** and refuses to claim availability when it fails, surfacing the kernel's own reason.
2. `doctor` therefore reports `none: sandbox unavailable, validation is refused` on such a host instead of advertising isolation it cannot provide.
3. `CarlsClient.open` no longer aborts on a host without isolation — read-only analysis and resolving existing approvals must stay possible. Validation is refused at execution time; **there is no unsandboxed fallback**.
4. Isolation-dependent tests **skip loudly with the reason** instead of failing or silently passing.

An intermediate version of the probe omitted the `lib`/`lib64` symlinks and wrongly declared the *working* Debian host incapable; that was caught and corrected before merge. After the fix, the Debian host still passes **134/134 with real isolation**.

**Consequence for the guarantees below: isolation-dependent behaviour is verified only on the Debian host.** The VM cannot verify it, and says so.

---

## 7. Phase 2 acceptance table

| Requirement | Status | Evidence |
|---|---|---|
| Daemon owns loop/scheduler/all writes; CLI never writes SQLite | Met | 2.1 suite; CLI has no storage/core import |
| One instance per workspace; stale lock recovery; live refusal | Met | second daemon exit 3; SIGKILL recovery |
| Loopback/Unix socket, mandatory token, no open CORS | **Partial** | TCP loopback + token verified. **Unix socket is not implemented**; the endpoint schema was narrowed to `tcp-loopback` so it no longer advertises it |
| Graceful SIGTERM | Met | lock + endpoint released, exit 0 |
| Versioned migrations + Phase1→Phase2 test | Met | 5 migration tests |
| WAL/FK/busy_timeout/synchronous per connection; checkpoint policy | Met | storage tests; ADR 0003 |
| No transaction across model/tool/approval waits | Met | short transactions only |
| Persistent queue, DAG, priority/fairness, concurrency 1 (cap 3) | Met | 15 scheduler tests |
| Leases with heartbeat/expiry/fencing epoch | Met | `LeaseLostError` on every write path |
| Retry classification/backoff/jitter/Retry-After | Met | simulated clock; real local 429/503/401 |
| Loop/no-progress pauses | Met | durable-history detection |
| Process supervision, group cancel, identity check | Met | 28 checks; grandchild killed; PID reuse unsignalled |
| Startup orphan reconciliation | Met | reaped vs lost, with events |
| Sandbox verified; doctor reports actual isolation | Met | real capability probe (§6) |
| Output limits with full artifact | Met | 8192 vs 400 000 bytes |
| Effect journal + no replay of confirmed effects | Met | 19 checks with real SIGKILL |
| Checkpoints at safe points; resume blocks on external change | Met | recovery suite |
| PLAN/AUTO/YOLO as data; precedence; YOLO respects denies | Met | 19 matrix tests |
| Resumable approvals bound to action/resources/policy/TTL | Met | changed-args test; restart test |
| Pending approval survives daemon restart | Met | real SIGKILL + second client |
| Budgets, estimated vs reported, unknown ≠ zero | Met | 10 tests + real daemon |
| Exhaustion pauses; resume after increase | Met | engine test + HTTP path |
| Attach/detach cursor, dedup, snapshot, backpressure | Met | zero duplicates; slow client non-blocking |
| Client close does not cancel; steer ≠ cancel | Met | asserted on real daemon |
| Independent remote CI | **Blocked** | Actions disabled at account level; not evaded |
| Live provider verification | **Not done** | no credentials; `test:live` reports skipped |

---

## 8. Actual recovery guarantees

What the system **does** guarantee, with evidence:

1. A run outlives its CLI and its SSE connection.
2. Two daemons cannot own one state directory; a crashed daemon's lock is recoverable.
3. A worker that lost its lease cannot write results.
4. No signal is sent to a PID whose recorded identity does not match; cancellation kills the process group including grandchildren; a sent signal is never treated as proof of exit.
5. A tool is not complete until the process exited **and** its streams closed.
6. A **confirmed** effect is never executed twice within a run.
7. An effect whose outcome cannot be proven becomes **ambiguous** and is never retried automatically.
8. A pending approval survives a daemon restart and can be resolved by a different client.
9. Budget exhaustion pauses with a reason and resumes after an operator increase.
10. Unknown cost is reported as unknown.

### Cases that require human intervention — by design

- Any **ambiguous external effect**. Never auto-retried, in any mode.
- An interrupted **process** invocation (build/test/validation). Never auto-rerun.
- A workspace that matches **neither** the pre-image nor the intended post-image.
- A workspace changed **outside** the engine since the last checkpoint.
- A process still alive after `SIGKILL` (reported `orphaned`).
- Budget exhaustion, expired approvals, and any action after a mode change (pending approvals are superseded).
- Instructions/security configuration edits, in every autonomous mode.

### What is explicitly **not** promised

- Exactly-once execution across process or network boundaries.
- That Git rollback undoes an external effect.
- Multi-day endurance.
- Production readiness, or security beyond the tested threat model.

---

## 9. Unverified, and known risks

**Not verified**
- **Live provider integration.** No credentials were used. Every provider test used a labelled double under `tests/` or a local fault-injection HTTP server. This is not live-provider verification.
- **Independent remote CI.** Blocked at account level.
- **macOS.** Identity and group-signal paths are implemented but never executed; `doctor` labels them `implemented-unverified`. **Windows** is unsupported and sends no signals.
- **Isolation on the instabox VM** (§6). Only the Debian host verified it.
- **Sustained-volume SSE loss.** At reconnect in the credential-free run there were 0 new events after the cursor, so no-loss was not stressed by a live producer. No-duplicate was meaningful.
- **External-effect adapters.** None exist, so the external rules are rule-level and unit-verified, not integration-measured.
- Multi-worker execution above 1 (the cap of 3 is enforced, not exercised).

**Known gaps and risks**
- Unix-socket transport is not implemented. The endpoint schema previously advertised it; it was narrowed to `tcp-loopback` during delivery so the contract no longer overstates capability.
- No TLS and no multi-user auth: the API is loopback plus a local token, suitable for a single operator on one machine.
- Resource limits are `prlimit`-based, not cgroup-based. Recorded ports are inventoried but reclamation is not verified against the OS.
- State grows linearly with runs; no retention/compaction policy yet.
- `managedRestrictions` is an input to the precedence function but no managed policy source is wired.
- Per-task budget limits, model price tables and filesystem disk quotas are not implemented.
- The HTTP budget-resume acceptance path uses an **injected** paused state (the state machine correctly forbids `blocked → paused`); the engine producing that pause is asserted separately by a real integration test.

---

## 10. Repository state

- Default branch `main` at `d138055` (merge of PR #8) before the delivery branch.
- Delivery branch: `phase-2/final-report` — soak harness, cross-host evidence, and the sandbox-capability fix.
- Working tree clean at each gate; every gate asserted it.
- No secrets in the repository or logs. Credentials were only ever read from the environment; the remote host was authenticated by piping an existing token through stdin, never printed or written to a file.

## 11. Evidence index

```
docs/evidence/verify-clean-*.log                     seven clean-clone gates
docs/evidence/phase2-acceptance-all.log              124 real-process checks
docs/evidence/phase2-soak-10min.log                  600 s / 1776 iterations / 0 failures
docs/evidence/phase2-2.1-daemon.md                   + acceptance log
docs/evidence/phase2-2.2-scheduler.md
docs/evidence/phase2-2.3-processes.md                + acceptance log
docs/evidence/phase2-2.4-effects.md                  + acceptance log
docs/evidence/phase2-2.5-modes.md                    + acceptance log
docs/evidence/phase2-2.6-budgets.md                  + acceptance log
docs/evidence/phase2-cross-host.md                   second-environment results
docs/evidence/phase2-cross-host-remote.log           Host B acceptance + 15-min soak
docs/evidence/github-ci-status.json                  Actions disabled (HTTP 422)
```
