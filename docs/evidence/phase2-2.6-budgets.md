# Evidence — subphase 2.6 (budgets and attach/detach)

- **Date (UTC):** 2026-11-04
- **Commit:** `2258d4f7653e24bcc6c7050923f51808e6793e4c`
- **Branch:** `phase-2/2.6-budgets`
- **Environment:** Debian GNU/Linux 13 (trixie), Linux 6.1.189+ x86_64, Intel Xeon @ 2.60GHz, 1.9 GiB RAM, Node v24.22.2, pnpm 12.16.1, bubblewrap 0.12.0, ripgrep 14.1.1, util-linux 2.41.5, git 2.47.3.

Results apply to this environment only.

## Clean-clone gate

Command: `bash scripts/verify-clean.sh --log-dir docs/evidence`
Raw log: `docs/evidence/verify-clean-2258d4f-20261104T162457Z.log`

**Result: PASS**, 75 seconds. Pristine clone, frozen install, lint, typecheck, tests, build, smoke, clean worktree. Local gate, **not** independent remote CI.

Test totals: **20 files, 134 tests passed.**

## Real-daemon acceptance

Command: `pnpm acceptance:budgets` (`node scripts/acceptance-budgets.mjs`)
Raw log: `docs/evidence/phase2-2.6-budgets-acceptance.log`

**Result: 27/27 checks passed.** Real daemon, real HTTP/SSE, real CLI subprocesses, real SQLite. **No live model was contacted.**

Verbatim highlights:

```
PASS  run --detach returned a run id and the CLI exited
PASS  run persisted after the creating CLI exited — state=blocked
PASS  SSE delivered a snapshot — snapshots=1
PASS  SSE delivered ordered event ids — ids=1,2,3,4,5,6
PASS  closing the SSE stream did not cancel the run — state=blocked
PASS  reconnect with Last-Event-ID delivered no duplicates — overlap=0
PASS  reconnect lost no events after the cursor — expected=0 missing=0
PASS  daemon stays responsive while a slow client is attached — health=8ms
PASS  a second client streams normally while the slow client lags — fast ids=16
PASS  unknown cost is reported as null, not zero — costUsd=null
PASS  the unknown-cost note says unknown is not zero
PASS  budget covers turns, tools, time, tokens, processes and disk
PASS  operator budget increase accepted over HTTP — status=200
PASS  the new limit is durable
PASS  budget.increased event is durable
PASS  budget increase without a token is refused — status=401
PASS  a decrease is refused — status=400
PASS  steer accepted over HTTP — status=200
PASS  steer did not cancel the run — state=paused
PASS  run.steered event is durable
PASS  no run.cancelled event was produced by steering
PASS  carls budget works over the daemon — code=0
PASS  carls mode accepts the new PLAN mode — code=0
PASS  carls steer works over the daemon — code=0
```

### Measurement method for the streaming checks
- **No duplicates:** the ids seen on the first stream are compared with the ids received after reconnecting with `Last-Event-ID`; the intersection must be empty.
- **No loss:** the durable history is fetched via `/events?after=0`, the ids strictly greater than the cursor are computed, and every one must appear in the resumed stream.
- **Slow client:** one reader sleeps 120 ms per frame while a second reader streams normally; `/v1/health` latency is measured during the throttled read (8 ms observed).

### Honest limitation of the reconnect measurement
In this credential-free run the engine finishes quickly, so at the moment of reconnection there were **0 new events after the cursor** (`expected=0 missing=0`). The no-duplicate check is therefore meaningful (16 events were replayed on the first stream, none repeated), but the no-loss check was not stressed by a live event producer in this particular run. The unit/integration SSE suite exercises cursor resumption with populated histories. A production-scale loss measurement under sustained event volume has **not** been performed.

### Honest limitation of the budget-resume measurement
The credential-free run ends `blocked`, and the state machine correctly forbids `blocked → paused`. To exercise the HTTP increase-and-resume path, the acceptance script **injects** the paused-at-budget state directly into SQLite, exactly as the engine would leave it. The engine *producing* that pause itself is asserted separately by `tests/integration/budgets.test.ts` ("the engine PAUSES on exhaustion and resumes after an operator increase"), which observes a genuine `budget.exhausted` event, a real `paused` state, and continued tool execution after the increase.

## Unit/integration tests — `tests/integration/budgets.test.ts` (10 tests)

- Estimated and provider-reported tokens stay in separate buckets; tool calls and disk bytes are measured.
- **Unknown cost is `null`, not `0`**, both from `cost()` and from `evaluate()`.
- Cost becomes known only when **every** token row is priced; one unpriced row keeps the total unknown; a fully priced run reports the exact sum (0.03).
- Negative and non-finite quantities are refused.
- A dimension crosses `warning` before `exhausted`; the exhaustion message tells the operator to increase and resume.
- Unlimited dimensions report `state: 'unlimited'`, `limit: null`.
- **Engine pause and resume:** a real run pauses at the tool limit, emits `budget.exhausted`, the model/engine/empty actors cannot raise the budget, a decrease is refused, a reason is required, and after an operator increase the same run executes more tools.
- A warning is emitted once per dimension.
- **Steer vs cancel:** steering leaves state and `controlRequest` untouched and emits `run.steered` with no `run.cancelled`; cancel is a separate command that actually cancels. The model cannot steer; an empty instruction is refused.

## Defects found and fixed during this subphase

1. **The CLI still rejected the new modes.** After 2.5, `carls mode` validated only `ask|accept-edits`. Found while writing the 2.6 acceptance script; corrected to accept all five modes, and the help text was updated.
2. **`processes` is not a valid ledger kind.** The migration's `CHECK` constraint does not include it. Rather than rewrite the table, process count is read from the authoritative `processes` table.
3. **Budget exhaustion used to block.** Three ad-hoc checks blocked the run, which made an operator increase impossible without a review cycle. Replaced with a single gate that pauses.
4. **Test interference from loop detection.** A budget test that repeated an identical `fs.list` was correctly paused by the 2.2 loop detector before the budget ran out. The test now alternates paths so it measures the budget, not the loop detector.

## Acceptance for 2.6

| Requirement | Status | Evidence |
|---|---|---|
| Budgets for tokens/time/tools/processes/disk | Met | six dimensions exposed and asserted |
| Cost if known; estimated vs reported | Met | separate buckets; priced-vs-unpriced test |
| Unknown cost is not zero | Met | `null` + explicit note, real daemon |
| Exhaustion pauses with reason | Met | engine integration test |
| Warning threshold | Met | 80 %, once per dimension |
| `budget_ledger` | Met | append-only rows with source |
| Resume after increase | Met | engine test + HTTP path (state injected, see limitation) |
| `run --detach` | Met | real CLI subprocess exits, run persists |
| SSE cursor / Last-Event-ID / heartbeats / dedup / snapshot | Met | snapshot + ordered ids + zero overlap |
| No loss on reconnect | Partially measured | 0 new events at reconnect in this run; SSE suite covers populated cursors |
| Backpressure; slow client nonblocking | Met | health 8 ms while throttled; second client unaffected |
| Client close does not cancel | Met | state unchanged after abort |
| Steer vs cancel distinct | Met | events and state asserted |

## Explicitly not verified in 2.6
- Sustained-volume reconnect loss measurement (see limitation above).
- Per-task limit enforcement, model price tables, filesystem disk quotas, cost-based pauses: **not implemented**.
- Live provider integration; independent remote CI; macOS/Windows; soak/endurance beyond seconds.
