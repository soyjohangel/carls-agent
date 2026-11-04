# Evidence — subphase 2.3 (process supervision, sandbox, orphans)

- **Date (UTC):** 2026-11-04
- **Commit:** `77c4422cc0fb01b389bd4325aea5757674642772`
- **Branch:** `phase-2/2.3-processes`
- **Environment:** Debian GNU/Linux 13 (trixie), Linux 6.1.189+ x86_64, Intel Xeon @ 2.60GHz, 1.9 GiB RAM, Node v24.22.2, pnpm 12.16.1, bubblewrap 0.12.0, ripgrep 14.1.1, util-linux 2.41.5, git 2.47.3.

Results apply to this environment only.

## Clean-clone gate

Command: `bash scripts/verify-clean.sh --log-dir docs/evidence`
Raw log: `docs/evidence/verify-clean-77c4422-20261104T151521Z.log`

**Result: PASS**, 66 seconds. Pristine clone, frozen install, lint, typecheck, tests, build, smoke, clean worktree. Local gate, **not** independent remote CI.

Test totals: **16 files, 85 tests passed.**

## Real-process acceptance

Command: `pnpm acceptance:processes` (`node scripts/acceptance-processes.mjs`)
Raw log: `docs/evidence/phase2-2.3-processes-acceptance.log`

**Result: 28/28 checks passed.** No test double is substituted for the OS here: the supervised commands are real `/bin/sh` trees with real grandchildren, the sandbox is real bubblewrap, and SQLite is real. **No model was contacted.**

Selected checks, verbatim from the log:

| Check | Observed |
|---|---|
| process identity is provable on this host | bootId present |
| process registered as running with pgid and boot id | PASS |
| crash left the process record active (no false completion) | PASS |
| orphan survived the supervising process going away | PASS |
| reconciliation processed the orphan | `Exited after SIGTERM` |
| orphan GRANDCHILD exited (group kill, not single pid) | pid observed gone |
| process record marked reaped | PASS |
| process.reaped event persisted | PASS |
| simulated PID reuse classified as lost | `Identity not provable; recorded as lost, no signal sent` |
| **foreign process was NOT signalled** | still alive after reconciliation |
| process.lost event persisted | PASS |
| cancellation verified the exit rather than assuming it | `Exited after SIGTERM` |
| cancellation killed the grandchild too | PASS |
| cancelled record is killed, not completed | PASS |
| refuses to finish while streams are open | PASS |
| context output bounded by maxOutputBytes | 8192 bytes |
| context flagged as truncated | PASS |
| **full output spooled to disk** | **400000 bytes** |
| total volume reported separately from the context slice | 400000 bytes |
| doctor reports supervision support explicitly | `linux/verified` |
| doctor reports the actual isolation backend | `linux-bubblewrap: namespaces, no network, masked credentials, resource limits` |
| doctor does not claim a live provider was verified | PASS |

### How the crash was produced

The acceptance script registers a live process tree, then closes the database handle **without ever calling `finish()`** and reopens it from disk — exactly the durable state a daemon killed mid-command leaves behind. It asserts the record is still active and the orphan still alive before reconciling. This models the crash's *durable consequence* faithfully.

The complementary OS-level fault injection — actually sending `SIGKILL` to a running daemon and recovering its lock — is in `pnpm acceptance:daemon` (21/21, subphase 2.1). The two together cover crash-during-command state and crash-of-daemon recovery.

## Unit/security tests — `tests/security/process-supervision.test.ts` (8 tests)

- Group termination kills the grandchild, verified by reading the grandchild's recorded PID and polling until it is gone.
- `finish()` throws when `streamsClosed: false`.
- **Simulated PID reuse**: recorded start ticks are overwritten so they no longer match the live process; `terminate()` reports `signalled: false` and the foreign process stays alive.
- Reconciliation returns `terminated` for the proven orphan and `lost` for the unprovable one, in one pass, with both events persisted.
- `policy: 'review'` records `orphaned` without killing.
- Port bookkeeping deduplicates and persists.
- Massive output: context ≤ 8192 bytes, spool ≥ 400 000 bytes, `outputTruncated: true`, spool not truncated.
- Platform reporting never claims unverified isolation; Windows maps to `unsupported`.

## Defects found and fixed during this subphase

1. **The "full" artifact was silently truncated.** The first output test observed 303 104 of 400 000 bytes on disk: exceeding the *context* limit killed the process mid-write. Fixed by spooling full output separately and making a context overflow non-fatal when a spool exists — only exhausting the disk spool kills the process. The test now observes 400 000 of 400 000.
2. **The supervisor's poll timer was `unref()`'d**, so Node exited with an unsettled top-level await whenever the supervisor was the only pending work. Removed `unref()`; the acceptance script then ran to completion.
3. **Test fixture bug**: `wait` inside a subshell did not wait for the grandchild, so the group leader exited early and a "never signalled" assertion failed spuriously. Corrected to `sleep & echo; wait` at the top level.

## Acceptance for 2.3

| Requirement | Status | Evidence |
|---|---|---|
| Linux/macOS supervision; Windows explicitly unsupported in doctor | Linux met and verified; macOS implemented-unverified; Windows unsupported | `supervisionSupport()`, doctor output |
| Long tools as process-group leaders; pid/pgid/start/boot recorded | Met | registration checks |
| Cancel: SIGTERM group → deadline → SIGKILL group, verify exit | Met | two-stage termination checks |
| Never kill by PID without identity check | Met | simulated PID reuse; foreign process unsignalled |
| Tool not complete until process exited and streams closed | Met | `finish()` refusal test |
| Timeouts / output limits / artifacts | Met | 8192-byte context, 400 000-byte spool |
| Daemon startup reconciliation of active processes/orphans | Met | reconciliation checks; wired into `startDaemon` |
| Sandbox verified backend; doctor reports actual isolation | Met | bubblewrap 0.12.0 probe; doctor isolation claim |
| No Docker socket / HOME / SSH / credentials mounted | Met (from 1.x, unchanged) | existing sandbox security suite |
| CPU/mem/process/time limits | Met | `prlimit` CPU, address space, fsize, nofile, nproc |
| SIGKILL mid-command and orphan handling | Met | crash-state acceptance + 2.1 SIGKILL daemon acceptance |
| Massive output truncated in context, full in artifact | Met | 28/28 log |

## Explicitly not verified in 2.3
- macOS: identity and group-signal code paths were **not executed**; doctor labels them `implemented-unverified`.
- Windows: unsupported by design.
- Live provider integration; independent remote CI; soak/endurance.
- Cgroup accounting and OS-level verification that recorded ports were reclaimed.
- Effect-journal recovery states, PLAN/AUTO/YOLO and budget enforcement: **not implemented yet**.
