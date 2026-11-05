# Soak attempt 1 — ABORTED by operator decision (environment defect)

- Commit: `2fa52de` (pinned, tree clean)
- Started: 2026-11-04T21:49:13Z
- Aborted: 2026-11-04T22:46:5xZ, at **t+3457 s (≈57.6 min)** of a 7200 s target
- Verdict for this attempt: **NOT A MEASUREMENT.** It neither passed nor failed;
  it was stopped before completion for a harness/environment reason. No
  throughput, latency or endurance claim may be drawn from it.

## Why it was stopped

`scripts/soak.mjs` creates its workspace and state under `os.tmpdir()`. On this
host **`/tmp` is tmpfs — a RAM-backed filesystem of only 992 MiB**:

```
Filesystem      Size  Used Avail Use% Mounted on
tmpfs           992M  608M  384M  62% /tmp
```

The soak's SQLite state grows without bound as it creates runs. Observed growth of
the state directory, and the corresponding fall in available memory:

| Elapsed | Iterations | Daemon RSS | State bytes | /tmp used | MemAvailable |
| --- | --- | --- | --- | --- | --- |
| 21 s | 80 | 129 092 KB | 3.3 MB | — | 1304 MiB |
| 1720 s | 5390 | 172 548 KB | 134 MB | — | 820 MiB |
| 3419 s | 10 050 | 178 608 KB | 249 MB | 608 MiB | 614 MiB |
| 3457 s | 10 150 | 178 616 KB | 251 MB | 610 MiB | 618 MiB |

Linear extrapolation to 7200 s put the state near **520 MB**, which would have
driven `/tmp` to roughly **880/992 MiB (≈89 %)** and `MemAvailable` to roughly
**350 MiB**. Two bad outcomes were becoming likely:

1. `ENOSPC` on tmpfs, producing iteration failures caused by the **measurement
   environment**, which would have been recorded as a product `FAIL`;
2. memory pressure crossing the stop threshold, degrading the run silently.

The standing instruction is explicit: on memory loss, stop, release pressure and
declare the incident rather than let it degrade. Waiting to see which failure
arrived first would have wasted the remaining hour and produced a misleading
verdict in either direction.

## What was observed before stopping (durability only, bounded window)

Over ≈57.6 minutes and 10 150 iterations: **0 iteration failures**, the daemon
never exited, descriptors stayed flat at **27→28**, and RSS growth decelerated
(120 → 172 MB in the first 29 min, then 172 → 179 MB in the next 29 min). These are
durability observations over a bounded window only. They are **not** a soak pass,
and the run's percentiles are deliberately not published as results.

## Cleanup performed

SIGTERM to the soak did **not** run its `finally` block, so it left an orphaned
daemon and a stale lock. Both were handled explicitly, by PID, never by a broad
pattern kill:

1. `SIGTERM` to daemon `55724` → exited cleanly;
2. confirmed lock owner `55709` was dead, then removed the stale lock deliberately;
3. removed `/tmp/carls-soak-*` (392 MB) to release the RAM it held.

Post-cleanup state: `/tmp` **218/992 MiB (22 %)**, `MemAvailable` **1292 MiB**,
gate lock free, no CARLS processes remaining.

## Correction applied before the commissioned run

The commissioned run places the soak's temporary workspace and state on **disk**,
not RAM, by launching with `TMPDIR=/home/user/soak-tmp`. Verified before starting:

- `stat -f /home/user/soak-tmp` → `ext2/ext3`, **not** tmpfs;
- 20 GB available on that filesystem;
- `os.tmpdir()` honours `TMPDIR`, so `mkdtempSync` lands there.

This is a **launch-configuration change, not a code change**, so the pinned commit
`2fa52de` is unchanged and no further PR was required. The validity criteria in
`docs/evidence/soak-validity-criteria.md` were **not** modified.

## Honest note on the harness

That the harness defaults to `os.tmpdir()` for unbounded state is a real weakness
worth fixing in the harness itself, so a future run cannot silently consume RAM.
It is recorded here as an open item rather than patched mid-measurement, because
changing the instrument during the measurement it is meant to judge is exactly
what the pre-registration forbids.
