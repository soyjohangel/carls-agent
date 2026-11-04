# ADR 0005 — Process supervision, identity and output artifacts (subphase 2.3)

Date: 2026-11-04. Status: accepted.

## Context

2.2 gave the daemon ownership of tasks, but a tool's OS process was still only a PID on an invocation row. That is not enough: PIDs are reused, a cancelled parent can leave grandchildren running, a daemon crash leaves processes nobody owns, and an output limit that also truncates the artifact destroys the evidence needed to diagnose a failure.

## Decision

### Identity before signalling
1. **A PID is not an identity.** Every supervised process records `pid`, `pgid`, kernel `start_ticks` and machine `boot_id` at registration.
2. **No signal without a proven identity.** `terminate()` first compares the recorded identity with the live process. If boot id or start ticks do not match — or either is unknown — nothing is signalled and the record becomes `lost`. This is re-checked *again* before escalating to `SIGKILL`, because the PID can be reused during the grace window.
3. **Platform support is reported, not assumed.** `supervisionSupport()` returns `verified` for Linux, `implemented-unverified` for macOS, `unsupported` otherwise. Windows is explicitly unsupported: identity cannot be proven there, so no signals are permitted. `doctor` prints this and the actual isolation backend.

### Group lifecycle
4. **Process-group leaders.** Long-running tools spawn detached, so the child is its own group leader and `pgid` equals its pid. Termination signals `-pgid`, never a bare pid.
5. **Two-stage termination with verification.** `SIGTERM` to the group → bounded grace → `SIGKILL` to the group → poll until the process is gone. A sent signal is never treated as proof of death; only observed exit is. If it survives `SIGKILL`, the record becomes `orphaned` for operator review rather than being reported as killed.
6. **Exit is not completion.** `finish()` refuses to mark a process finished while its streams are open. The sandbox resolves on `close` (exit *and* stream closure), and only then does the engine record `process.exited`.
7. **Registration precedes effects.** The record is written in the spawn callback, before further output is consumed, so a crash always leaves something reconciliation can act on.

### Reconciliation
8. **Startup reconciliation.** Before accepting work the daemon scans active process records. Proven orphans are terminated group-wide and marked `reaped`; unprovable identities are marked `lost` with no signal; `policy: 'review'` records without killing. Every outcome emits a durable `process.reaped` / `process.lost` / `process.orphaned` event.
9. **Ports are recorded** per process so service cleanup has an inventory.

### Output limits versus evidence
10. **Two different limits.** The context-facing buffer stays bounded by `maxOutputBytes`. Full output is spooled to disk (0600) with a separate, larger hard cap, and the artifact records the spool path, byte count and truncation flag.
11. **A context overflow must not kill the process when a spool exists.** Only exhausting the disk spool is fatal. Without a spool the process is stopped, because there is nowhere to put the rest. `totalOutputBytes` reports the true volume independently of the context slice.

## Alternatives considered

- **Kill by PID.** Rejected: PID reuse would signal an unrelated process. Identity checking is the whole point.
- **`SIGKILL` immediately.** Rejected: no chance to flush output or clean up children. Two-stage with a bounded grace is both safer and observable.
- **Trust `SIGKILL` as proof of exit.** Rejected: uninterruptible states exist. The code polls and reports `orphaned` when it cannot verify.
- **One output limit for context and artifact.** Rejected after testing: the "full" artifact was silently truncated to 303 104 of 400 000 bytes because the context overflow killed the process mid-write.
- **Adopt orphans instead of killing them.** Rejected as a default: an unowned process with an unknown mandate is a liability. `policy: 'review'` exists for operators who want to inspect first.

## Consequences

- Verified with real processes: a crash-equivalent leaves the record active, restart reaps the orphan **and its grandchild**, and a simulated PID reuse leaves the foreign process alive and unsignalled.
- Massive output is bounded in context and complete on disk (400 000 of 400 000 bytes spooled).
- macOS identity/group code paths exist but have **not** been executed here; doctor labels them unverified rather than claiming support.
- Still not implemented: cgroup-based resource accounting, port reclamation verification against the OS, and adopting (rather than terminating) an orphan after operator confirmation.
