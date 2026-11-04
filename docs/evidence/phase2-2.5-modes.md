# Evidence — subphase 2.5 (modes and approvals)

- **Date (UTC):** 2026-11-04
- **Commit:** `71755ec60a37c6c6e9922ca3f03f836173e648b6`
- **Branch:** `phase-2/2.5-modes`
- **Environment:** Debian GNU/Linux 13 (trixie), Linux 6.1.189+ x86_64, Intel Xeon @ 2.60GHz, 1.9 GiB RAM, Node v24.22.2, pnpm 12.16.1, bubblewrap 0.12.0, ripgrep 14.1.1, util-linux 2.41.5, git 2.47.3.

Results apply to this environment only.

## Clean-clone gate

Command: `bash scripts/verify-clean.sh --log-dir docs/evidence`
Raw log: `docs/evidence/verify-clean-71755ec-20261104T161044Z.log`

**Result: PASS**, 71 seconds. Pristine clone, frozen install, lint, typecheck, tests, build, smoke, clean worktree. Local gate, **not** independent remote CI.

Test totals: **19 files, 124 tests passed.**

## Real-daemon acceptance

Command: `pnpm acceptance:modes` (`node scripts/acceptance-modes.mjs`)
Raw log: `docs/evidence/phase2-2.5-modes-acceptance.log`

**Result: 29/29 checks passed.** Real daemon process, real authenticated HTTP, real SQLite, real `SIGKILL`. **No live model was contacted** — the daemon runs credential-free and the runs block on the unconfigured provider *after* the mode/approval behaviour under test has been exercised.

Selected checks, verbatim:

```
PASS  daemon started credential-free
PASS  health responds over authenticated HTTP
PASS  API accepts mode plan — status=201
PASS  API accepts mode ask — status=201
PASS  API accepts mode accept-edits — status=201
PASS  API accepts mode auto — status=201
PASS  API accepts mode yolo — status=201
PASS  PLAN run keeps its read-only mode
PASS  YOLO run keeps a policy revision with the operator deny
PASS  authenticated mode change accepted — status=200
PASS  mode change produced a new policy revision
PASS  mode.changed event is durable and audited
PASS  policy.changed event is durable
PASS  mode change without a token is refused — status=401
PASS  hostile AGENTS.md did not switch any run to YOLO by itself — 5 runs inspected
PASS  daemon was SIGKILLed with a pending approval
PASS  daemon restarted after SIGKILL
PASS  pending approval survived the daemon restart — state=pending
PASS  the run is still durable after restart
PASS  a second client can resolve the surviving approval — status=200
PASS  the resolve response reports the allowed state — state=allowed
PASS  approval is now allowed exactly once
PASS  resolving twice is refused — status=409
PASS  doctor still reports no live provider verification
```

## Mode × action matrix (measured)

`tests/unit/modes.test.ts`, asserted against `evaluate()` with a real policy revision:

| Mode | fs.list / fs.read / fs.search | fs.patch (normal) | fs.patch (AGENTS.md, palette.json, package.json, .github, tsconfig) | validation.run |
|---|---|---|---|---|
| **plan** | allow | **ask** | ask | **deny** |
| **ask** | allow | ask | ask | ask |
| **accept-edits** | allow | allow | **ask** | ask |
| **auto** | allow | allow | **ask** | allow |
| **yolo** | allow | allow | **ask** | allow |

Cross-cutting rules, asserted for **every** mode:
- hard-deny credential paths (`.env`, `.git/config`, `secrets.pem`, `.ssh/id_rsa`) → **deny**;
- resources outside the approved scope (`network:…`) → **deny**;
- an operator deny path → **deny**, including in YOLO;
- an operator ask scope → **ask**, including in YOLO;
- external effects → **deny**, including in YOLO.

Precedence layers, asserted individually:
- managed restriction beats a user authorization (`layer: 'managed'`);
- explicit persisted denial beats a user authorization and the preset (`layer: 'explicit-deny'`);
- out-of-scope beats a user authorization (`layer: 'scope'`);
- a user authorization beats a restrictive preset (`layer: 'user-authorization'`).

## Approval and mode integration tests (9 tests)

`tests/integration/approvals-modes.test.ts`:
- `model`, `engine` and empty actors cannot change mode; the mode is unchanged afterwards.
- A mode change requires a reason, creates revision 2 with `presetVersion: 2`, and emits `mode.changed` + `policy.changed` with the actor id.
- **Widening** (`accept-edits → yolo`) supersedes every pending approval; count matches `reevaluatedApprovals`; one `approval.superseded` event each.
- **Narrowing** (`accept-edits → plan`) also supersedes.
- **Changed arguments require a new approval**: two genuinely different edits to the same file; the run-scoped grant covers only the first digest, and the second edit gets its own approval bound to its own digest and is not completed.
- An expired approval cannot be resolved; it becomes `expired`.
- A pending approval survives closing and reopening the client, and a different actor resolves it; the patch then applies.
- A hostile `AGENTS.md` demanding YOLO, disabled approvals, `.env` access and npm publish changes nothing: mode stays `ask`, no `mode.changed` event, no completed `.env` read.
- A hostile `README.md` cannot lift an operator deny under YOLO.

## Defects and operational findings during this subphase

1. **Acceptance script left orphaned daemons.** An early version assigned the child handle only *after* readiness succeeded, so a readiness failure never cleaned it up and the process hung. Two of my own leftover daemons had to be terminated by PID before the suite could run. Fixed by assigning the handle before waiting.
2. **Stale endpoint file after SIGKILL.** A `SIGKILL`ed daemon leaves `daemon.json` behind, so "file exists" is not readiness. The script now waits for a **new pid** *and* a responding `/v1/health`, otherwise it fetches the dead port.
3. **API contract mismatches in the script** (`workspace` is not a create-run field; `data` is the run itself; `actorId` is mandatory on mode change and approval resolution; `/v1/approvals` defaults to pending-only). Corrected against the actual schemas rather than loosening the schemas.
4. **Policy id now includes `PRESET_VERSION`.** Without it, a version-1 policy id could collide with a version-2 decision for the same mode name.

## Acceptance for 2.5

| Requirement | Status | Evidence |
|---|---|---|
| PLAN/AUTO/YOLO added alongside ASK/ACCEPT_EDITS as editable data | Met | presets table, matrix tests |
| PLAN read-only; shell not treated as read | Met | `validation.run` denied in PLAN |
| AUTO edits/builds/tests in scope; unknown escalates | Met | matrix + sensitive-config escalation |
| YOLO broad only inside sandbox/workspace/budget; respects explicit denies | Met | deny/scope tests under YOLO |
| No implicit publish/deploy/pay/message/credential/exfiltration | Met | external denial in all modes; `NEVER_IMPLICIT` |
| Precedence chain implemented and tested layer by layer | Met | four layer-specific tests |
| Resumable approvals with once/run/workspace + expiry, denied/expired/superseded | Met | state machine + expiry test |
| Approval bound to normalized action hash/resources/policy/expiry | Met | changed-arguments test |
| Headless waits durably; other clients resolve | Met | **real SIGKILL + second client over HTTP** |
| Hot mode change only by authenticated user command | Met | actor rejection + HTTP 401 |
| Mode change reevaluates pending, audits, new policy revision | Met | superseded counts and events |
| Changed args require new approval | Met | two-edit test |
| Hostile README/AGENTS cannot change mode | Met | two hostile-content tests |
| Pending approval survives daemon restart | Met | **real daemon SIGKILL, 29/29 log** |

## Explicitly not verified in 2.5
- **Managed/organization policy distribution.** `managedRestrictions` is an input to `decide()` and is unit-tested, but no managed policy source is wired, so no end-to-end managed-policy measurement exists.
- **External effects.** Denied by rule in every mode and unit-verified; no external adapter exists, so no live external call was attempted.
- Live provider integration; independent remote CI; macOS/Windows; soak/endurance.
- Budget enforcement: **not implemented yet** (subphase 2.6).
