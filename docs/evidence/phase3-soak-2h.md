# Phase 3 exclusive soak — `2fa52de`

**Verdict: `VALID` / `PASS`.** 7200 s, 18 357 iterations, **0 failures**, **0 stalls**.

- Measured commit: **`2fa52de01691cd57a541338d0df5c4d2129890b3`**, working tree clean
  before, during and after the run.
- Started `2026-11-04T22:48:36.854Z`, finished `2026-11-05T00:48:3xZ`.
- Raw evidence: `phase3-soak-2h-2fa52de.log`, `phase3-soak-2h-2fa52de.json`
  (the JSON includes all 1835 raw samples).
- Criteria applied: `docs/evidence/soak-validity-criteria.md`, **committed before
  the run and not modified afterwards**.

## Why the commit is `2fa52de` and not `b2358fa`

The commissioned pin was `b2358fa`. The mandatory pre-soak artifact audit found a
real defect, which required PR #14; per the standing instruction the commit was
re-pinned after merging. `b2358fa` → `2fa52de` (PR #14, `98ab10a` + gate-log commit).

That audit also **retracted a false claim** in the 3.1d report: the migration copy
in `dist/migrations` was never read, because `../migrations/` resolves to the source
tree from both `src` and `dist`. Since `packages/storage` ships only `dist`, an
installed package would have found no migrations at all. Fixed by preferring
`./migrations/` next to the running module, with two new guards proven to fail on a
broken build. Details in `docs/evidence/phase3-3.1d.md`.

## Host and runtime

| Item | Value |
| --- | --- |
| Host | Host A only (Host B excluded from Phase 3: sandbox cannot mount `/proc`) |
| OS | Debian GNU/Linux 13 (trixie) |
| CPU | 2 × Intel Xeon @ 2.60 GHz |
| RAM | 1983 MiB total |
| Disk | 25 G, 20 G available (`ext2/ext3`) |
| `/tmp` | **tmpfs, 992 MiB** — see the aborted attempt below |
| Node | v24.22.2 (pinned) |
| pnpm | 12.16.1 (pinned) |
| git | 2.47.3 |
| bubblewrap | 0.12.0 |

Precondition at start: `idle: true`, load 0.14 per CPU (limit 0.5), 1304 MiB
available (limit 700). Host at end: load 0.33 per CPU, 895 MiB available.

## Exclusivity was verified, not assumed

- No gates, builds, tests or foreign daemons were running at start.
- The soak held the canonical host lock for the whole run:
  `{"name":"soak:120min","pid":117782,...}`.
- **Live contention probe during the run:** `pnpm test` was **refused with exit 3**
  — `[gate-lock] host gate lock is held by soak:120min (pid 117782)`.
- Lock released on completion; no soak or daemon processes remained.

A lock-path hazard was caught and corrected before measuring: `LOCK_PATH` derives
from `os.tmpdir()`, so redirecting `TMPDIR` moved the lock and **broke mutual
exclusion** with the gates. The run was restarted with
`CARLS_GATE_LOCK=/tmp/carls-host-gate.lock` pinned explicitly, and exclusion was
then re-verified live. Recorded as an open harness item below.

## Results

| Metric | Value |
| --- | --- |
| Duration | **7200 s** (target met exactly) |
| Iterations | **18 357** |
| Runs created | 18 357 |
| Iteration failures | **0** |
| Samples | **1835** |
| Daemon alive at end | **true** |
| State on disk at end | 454 660 650 B (≈434 MiB) |

### Percentiles (nearest-rank, with sample size)

| Distribution | p50 | p95 | p99 | max | n |
| --- | --- | --- | --- | --- | --- |
| Daemon RSS (KB) | 173 408 | 175 980 | 176 080 | 176 256 | 1835 |
| Open descriptors | 28 | 28 | 28 | 28 | 1835 |
| Event latency (ms) | 118 | 178 | 184 | 209 | **18 357** |
| Inter-sample interval (s) | 4 | 5 | 5 | **5** | 1834 |

Event latency is measured end to end: from the create request being accepted to the
first SSE frame arriving on that run's stream. Minimum observed 43 ms.

### Stalls

| Criterion | Limit | Observed |
| --- | --- | --- |
| Stall threshold (gap) | > 60 s | — |
| Stalled fraction | ≤ 5 % | **0.0 %** |
| Stalled seconds | — | **0 s** |
| Stall count | — | **0** |
| Largest single stall | ≤ 120 s | **5 s** |

No stall windows to report: the largest inter-sample gap in the entire two hours
was 5 s, equal to the nominal cadence.

## Durability (observed)

- The daemon survived 7200 s and 18 357 create/attach/disconnect cycles without
  exiting and without a single failed iteration.
- **Descriptors did not leak:** 27 at start, 27 at end, p50–max all 28.
- **RSS plateaued rather than climbing:** 118 152 KB start → 176 256 KB peak →
  171 000 KB end. Growth was front-loaded and then reversed:

| Quarter | Elapsed | RSS (KB) | fds | Event p50 (ms) | State (MiB) |
| --- | --- | --- | --- | --- | --- |
| Q1 | 1502 s | 172 956 | 28 | 69 | 109 |
| Q2 | 3201 s | 175 392 | 28 | 88 | 217 |
| Q3 | 5084 s | 175 908 | 28 | 103 | 325 |
| Q4 | 7197 s | 171 000 | 27 | 118 | 434 |

- State persisted and grew on disk as expected; the harness cleaned up its own
  temporary tree on exit.

## Throughput and latency — what may be concluded

Because the measurement is `VALID`, the latency percentiles above may be quoted as
responsiveness figures **for this scenario on this host**: a single daemon, 2 CPUs,
1983 MiB, one client creating runs sequentially with a brief stream attach, and a
provider deliberately configured **without credentials**.

Even so, two honest qualifications:

1. **Event latency drifted upward with accumulated state:** p50 69 ms in Q1 → 118 ms
   in Q4, while state grew 109 → 434 MiB. That is consistent with a growing SQLite
   database and **no retention policy**, which is a known open gap. It is not a
   memory leak, and it is not proof of a specific cause without further measurement.
2. **18 357 iterations is not a throughput benchmark.** Iterations are paced by the
   harness (`sleep 250 ms`), so the count reflects the pacing, not the daemon's
   capacity. No saturation or maximum-throughput claim is made.

## Attempt 1 was aborted, and is not a result

An earlier attempt on the same commit was **stopped at t+3457 s (≈57.6 min)** and is
recorded in `soak-attempt1-aborted.md` / `.log`. It is **not** a measurement and
nothing is concluded from it.

Cause: the harness places its state under `os.tmpdir()`, and on this host `/tmp` is a
**992 MiB tmpfs**. Unbounded state growth was consuming RAM — available memory fell
1304 → 614 MiB while `/tmp` reached 608/992 MiB. Extrapolation put the run at ≈89 %
tmpfs and ≈350 MiB available by 7200 s, risking `ENOSPC` failures attributable to the
environment rather than the product.

Per the standing stop rule the run was stopped, pressure released and the incident
declared instead of allowing silent degradation. Cleanup was explicit and by PID:
daemon SIGTERM'd, stale lock removed only after confirming its owner was dead, and
392 MB of tmpfs reclaimed (available memory returned to 1292 MiB).

The commissioned run then used `TMPDIR=/home/user/soak-tmp` on **disk** (verified
`ext2/ext3`, 20 G free). This is launch configuration, not a code change, so the
pinned commit was unchanged and the validity criteria were **not** touched. With
state on disk, available memory stayed between roughly 895 and 1035 MiB for the
whole two hours.

## What this does NOT demonstrate

- **It does not demonstrate multi-day endurance.** Two hours is a bounded window;
  no claim about days of operation is made or implied.
- **It does not demonstrate quality with real models.** No model was contacted: the
  provider had no credentials by design and `liveProviderVerified` is false. This
  exercises daemon durability and run churn, not reasoning, planning or team quality.
- **It does not demonstrate multi-host or distributed behaviour.** One host, one
  daemon, one sequential client.
- **It does not exercise the campaign orchestration path under soak.** The churn is
  run-level. Campaign/review/budget correctness rests on the deterministic suite
  (255/255), not on this soak.
- **It says nothing about retention.** State grew to 434 MiB in two hours with no
  pruning; long-run disk behaviour is unmeasured.

## Open items surfaced by this exercise

1. `scripts/soak.mjs` defaults to `os.tmpdir()` for unbounded state. On a RAM-backed
   `/tmp` this consumes memory. It should choose a disk-backed location or accept an
   explicit `--state-root`, rather than relying on the operator to set `TMPDIR`.
2. `LOCK_PATH` also derives from `os.tmpdir()`, so changing `TMPDIR` silently moves
   the lock and defeats mutual exclusion. The canonical lock path should be fixed
   independently of `TMPDIR`.
3. SIGTERM to the soak does not run its `finally` block, leaving an orphaned daemon
   and a stale lock. It should install a signal handler that shuts down cleanly.
4. No retention policy: state and event rows grow without bound, and event latency
   drifted with them.

None of these were patched during the measurement. Changing the instrument while it
is measuring is exactly what the pre-registration forbids.

## Scope stop

3.2–3.6 and Phase 4 were **not** started. The ShareLLM key remains **unrotated**
(operator pending) and was **not** used.
