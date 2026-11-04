# Evidence — cross-host verification and the isolation-capability defect

Date: 2026-11-04. Branch: `phase-2/final-report`.

Phase 2 delivery was repeated on a **second, larger host** to test whether the
guarantees depended on the original environment. They partly did, and the check
found a real defect.

## Hosts

| | Host A (original) | Host B (instabox VM) |
|---|---|---|
| OS / kernel | Debian 13 trixie, Linux 6.1.189+ | Linux 6.18.60-instabox (Firecracker) |
| CPU | Intel Xeon @ 2.60 GHz | 4 vCPU |
| RAM | 1.9 GiB | 7964 MiB |
| Disk free | — | 11 GiB |
| Node | v24.22.2 | v24.22.2 (installed and SHA256-verified to the repo pin) |
| pnpm | 12.16.1 | 12.16.1 (pinned) |
| bubblewrap | 0.12.0 | 0.12.0 |
| ripgrep | 14.1.1 | 14.1.1 |
| util-linux | 2.41.5 | 2.41.5 |
| Engine UID | non-root | non-root (1000) |

Host B was provisioned to the **exact** runtime the repository pins, so version
drift is not a variable in the comparison.

## What Host B could not do

`bwrap` is installed and reports a version, but the kernel refuses the namespace:

```
$ bwrap --unshare-all --ro-bind /usr /usr --symlink usr/bin /bin --proc /proc --dev /dev -- /bin/echo hello
bwrap: Can't mount proc on /proc: Operation not permitted
```

`overlay` is present in `/proc/filesystems`, unprivileged user namespaces work
(`unshare --user --map-root-user` succeeds), and seccomp is not filtering. The
specific refusal is mounting a new `proc` inside the namespace.

## The defect this exposed

`BubblewrapBackend.probe()` previously checked only:
platform is Linux, UID is non-root, the `bwrap`/`prlimit` binaries exist, and
`bwrap --version` succeeds. On Host B all four hold, so `probe()` returned
`available: true` — and then **every real validation failed**.

Observed on Host B before the fix: **8 tests failed**, all traceable to this:
4 sandbox security tests, the vertical ASK/ACCEPT_EDITS tests, the daemon
approval-resume test, the output-limit test, and the fresh-checkout gate.

This is precisely the failure mode the specification forbids: claiming isolation
that was never verified.

## The fix

1. **`probe()` now constructs a real namespace** (`--unshare-all` with the same
   mount set as a real run, executing `/usr/bin/true`), caches the outcome per
   binary+UID, and throws with the kernel's own message when it fails.
2. **`doctor` reports the truth.** On Host B:
   ```
   sandboxError: Sandbox unavailable: bubblewrap cannot construct a namespace on
                 this host (bwrap: Can't mount proc on /proc: Operation not
                 permitted). No host fallback is permitted.
   isolationClaim: none: sandbox unavailable, validation is refused
   ```
   On Host A it still reports
   `linux-bubblewrap: namespaces, no network, masked credentials, resource limits`.
3. **The client stays usable read-only.** `CarlsClient.open` no longer aborts when
   validation is configured but isolation is unavailable — inspecting runs and
   resolving approvals must remain possible. Validation is refused at execution
   time; **there is no unsandboxed fallback**.
4. **Isolation-dependent tests skip loudly** with the reason, instead of failing
   or silently passing.

### A mistake made and corrected during the fix

The first version of the capability probe omitted the `lib`/`lib64` symlinks, so
the dynamically linked test binary could not find its interpreter. It therefore
declared the **working** Host A incapable and broke 51 tests. The probe was
corrected to replicate the real mount set. This is recorded because it is exactly
the kind of false negative a capability check can introduce.

## Results after the fix

| | Host A | Host B |
|---|---|---|
| `pnpm test` | **134 passed**, 0 skipped | **127 passed, 7 skipped, 0 failed** |
| Real isolation | Verified | Correctly reported unavailable |

Host B skip reasons (verbatim from the run):

```
[sandbox tests] SKIPPED: Sandbox unavailable: bubblewrap cannot construct a
  namespace on this host (bwrap: Can't mount proc on /proc: Operation not
  permitted). No host fallback is permitted.
[vertical tests] SKIPPED: <same reason>
[output-limit test] SKIPPED: <same reason>
[daemon isolation test] SKIPPED: <same reason>
```

## Real-process acceptance on Host B

Raw log: `docs/evidence/phase2-cross-host-remote.log`.

**77 PASS, 0 FAIL** across the three suites that do not require isolation:

| Suite | Checks |
|---|---|
| `acceptance:daemon` | 21 |
| `acceptance:modes` | 29 |
| `acceptance:budgets` | 27 |

`acceptance:processes` and `acceptance:effects` were **not** run on Host B: they
require real sandboxed execution and would be meaningless there. Their evidence
remains Host A only (28 and 19 checks respectively).

## Soak on Host B — 15 minutes

Raw log: `docs/evidence/phase2-cross-host-remote.log`.

```
duration_s      : 900
iterations      : 3198
failures        : 0
runs_created    : 3198
samples         : 319
rss_first_kb    : 119720
rss_last_kb     : 139144
rss_growth_kb   : 19424
fd_first        : 27
fd_last         : 28
fd_growth       : 1
state_bytes     : 79665671
daemon_alive    : true
```

Interpretation of the two numbers that could look like leaks:

- **`fd_growth: 1` is a baseline artifact, not a leak.** The descriptor count was
  27 in the very first sample (iteration 10) and **28 in all 318 remaining
  samples** through iteration 3190. Distribution: `{27: 1, 28: 318}`.
- **RSS peaked at 243 464 kB mid-run and ended at 139 144 kB**, i.e. below the
  peak and only 19 MB above the first sample. Garbage collection reclaimed;
  this is not monotonic growth.

Throughput comparison, same harness, same pinned runtime:

| | Host A | Host B |
|---|---|---|
| Duration | 600 s | 900 s |
| Iterations | 1776 | 3198 |
| Iterations/s | ~2.96 | ~3.55 |
| Failures | 0 | 0 |
| Descriptor growth | 0 | 0 (after baseline) |
| Daemon alive at end | yes | yes |

**Neither soak demonstrates multi-day endurance.** They are 10- and 15-minute
bounded measurements on two hosts.

## Interpretation, stated plainly

- The daemon, queue, leases, effect journal, modes, approvals, budgets and SSE
  behaviour reproduce on a second host with a different kernel and 4× the memory.
- **Isolation-dependent guarantees are verified on Host A only.** Host B cannot
  verify them and now says so instead of implying otherwise.
- A larger machine is not automatically a more capable one for this workload:
  Host B is faster but cannot provide the isolation the sandbox requires.
