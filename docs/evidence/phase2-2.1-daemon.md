# Evidence — subphase 2.1 (daemon and storage)

- **Date (UTC):** 2026-11-04
- **Commit:** `803259b230a94862da83d649cd2ddeb2249e2b91`
- **Branch:** `phase-2/2.1-daemon`
- **Environment:** Debian GNU/Linux 13 (trixie), Linux 6.1.189+ x86_64, Intel Xeon @ 2.60GHz, 1.9 GiB RAM, Node v24.22.2, pnpm 12.16.1, git 2.47.3, bubblewrap 0.12.0, ripgrep 14.1.1, util-linux 2.41.5.

Results apply to this environment only.

## Clean-clone gate

Command: `bash scripts/verify-clean.sh --log-dir docs/evidence`
Raw log: `docs/evidence/verify-clean-803259b-20261104T144709Z.log`

**Result: PASS**, total duration 52 seconds.

| Step | Result |
|---|---|
| pristine clone (no `node_modules`, `dist/`, `*.tsbuildinfo`) | PASS |
| runtime version check | PASS |
| `pnpm install --frozen-lockfile` | PASS |
| `pnpm lint` | PASS |
| `pnpm typecheck` | PASS |
| `pnpm test` | PASS — 13 files, **56 tests** |
| `pnpm build` | PASS |
| `pnpm smoke` | PASS |
| worktree clean after verification | PASS |

This is a local gate, **not** independent remote CI.

## Real-process daemon acceptance

Command: `pnpm acceptance:daemon` (script `scripts/acceptance-daemon.mjs`)
Raw log: `docs/evidence/phase2-2.1-daemon-acceptance.log`

**Result: PASS — 21 checks.** The daemon runs as a separate OS process and the CLI as another. No test double is injected; the provider has no credentials by design, so the model call fails and the run reaches `blocked`. **No live model was contacted.**

| Check | Result |
|---|---|
| daemon writes a discovery endpoint | PASS |
| endpoint is loopback only (`http://127.0.0.1:<port>`) | PASS |
| endpoint file is mode 0600 | PASS |
| second daemon exits non-zero (exit 3) | PASS |
| second daemon reports a lock conflict | PASS |
| CLI returns a run id and detaches | PASS |
| run still exists after the creating CLI exited | PASS |
| daemon reached a durable state without a live model (`blocked`) | PASS |
| no live provider verification is claimed | PASS |
| attach replays durable history (16 events) | PASS |
| history has no duplicates | PASS |
| history is ordered | PASS |
| cursor resume delivers no old events | PASS |
| request without token is rejected (401) | PASS |
| stale lock file remains after SIGKILL | PASS |
| daemon recovers a stale lock after SIGKILL | PASS |
| restarted daemon reports no error | PASS |
| run history survives daemon restart | PASS |
| SIGTERM shuts down cleanly (exit 0) | PASS |
| lock released on shutdown | PASS |
| endpoint removed on shutdown | PASS |

## In-process integration tests

`tests/integration/daemon.test.ts` — 8 tests passed:
- run continues after the creating client disconnects; attach replays history without duplicates (sequences unique and ordered);
- a second daemon on the same state directory fails cleanly, first stays healthy;
- a stale lock from a dead process is recovered;
- approval resolved over HTTP resumes the same run with exactly one `fs.patch` and validation exit code 0;
- mode change is operator-only, creates a new policy revision, is audited, and rejects a `model` actor;
- requests without a token → 401, wrong token → 401, cross-origin → 403, authorized → 200 with `liveProviderVerified: false`;
- the daemon binds loopback only;
- the discovery token never appears in the event log.

The provider in these tests is the labelled `ScriptedProvider` test double under `tests/fixtures/`. It is not live verification.

## Migration and storage tests

`tests/unit/migration.test.ts` — 5 tests passed:
- a genuine Phase 1 database (built by applying only `001`) migrates in place; both migrations recorded once; legacy workspace/run rows intact; new task columns default to `pending`/`attempts 0`/`max_attempts 3`; new invocation columns default to `proposed`/`read`; new tables empty; reopen is idempotent;
- a failing migration statement leaves no partial schema (transactional rollback);
- self-dependency rejected by the schema `CHECK`;
- every connection (writer and read-only) reports `journal_mode=wal`, `foreign_keys=1` and its own `busy_timeout`; writer reports `synchronous=2`; read-only refuses write transactions;
- WAL bounded: 1500 write transactions of 4 KiB (~6 MB logical) keep the WAL under 4 MB with periodic passive checkpoints, and a truncating checkpoint brings it under 128 KB while all 1500 rows remain.

## Acceptance for 2.1

| Requirement | Status | Evidence |
|---|---|---|
| Headless daemon owns loop and all SQLite writes | Met | `apps/daemon`; CLI has no storage/core dependency |
| One instance per workspace/state dir; PID, start time, boot id; recover dead, refuse live | Met | lock tests + real-process second-start check |
| Fastify typed API: create/list/status/pause/resume/cancel/approval/mode/SSE | Met | `packages/contracts/src/api.ts`, `carls schema api`, daemon tests |
| Loopback only, mandatory token, no open CORS, remote bind disabled | Met | 401/403 checks; no remote-bind flag exists |
| Ordered SIGTERM shutdown | Met | exit 0, lock and endpoint released |
| CLI sends commands; auto-starts daemon; `--json` versioned | Met | CLI rewritten; envelope `{apiVersion, ok, data}` |
| Per-connection WAL/foreign_keys/busy_timeout; synchronous decided in ADR | Met | pragma test; ADR 0003 chooses FULL |
| Single logical writer; short transactions; no transaction across model/tool/approval | Met | engine unchanged in that respect; runtime launches outside transactions |
| Versioned transactional migrations + Phase 1 → Phase 2 test | Met | migration suite |
| Explicit WAL checkpoint policy + bounded-growth test | Met | WAL test |
| Schema: runs, tasks, leases, events, invocations, approvals, processes, checkpoints, artifacts, budget_ledger, policy_revisions | Met | migration 002 (additive) |
| Run continues after CLI closes; attach without duplicates | Met | real-process + integration tests |
| Two simultaneous daemons: one fails cleanly | Met | exit 3 with lock-conflict message |

## Explicitly not verified in 2.1
- Live provider integration (no credentials; the run intentionally blocks).
- Independent remote CI (account-level restriction).
- macOS and Windows; `carls doctor` states only Linux is supported.
- Soak/endurance: nothing here measures runs longer than seconds.
- Scheduler, lease fencing, retries, loop detection, process supervision and orphan reconciliation, effect-journal recovery, PLAN/AUTO/YOLO, budget enforcement: **not implemented in 2.1**. The schema reserves space; no behaviour is claimed.
