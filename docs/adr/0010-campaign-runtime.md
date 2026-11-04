# ADR 0010 — Campaign runtime over the existing agent loop

Status: accepted (Phase 3.1b). Date: 2026-11-04. Supersedes nothing; extends ADR 0009.

## Context

ADR 0009 added campaign contracts, admission control and result validation, but
campaigns were not reachable from the daemon: nothing created them, nothing
executed a coordinator, and the CLI could not see them. The obvious shortcut —
a campaign manager with its own loop and its own in-memory plan — would have
created a second engine beside the one Phase 2 hardened.

## Decision

### The coordinator is an ordinary run

`CampaignService.start()` creates a normal run through `CarlsClient.start()` and
enqueues it on the existing daemon queue. It is claimed by the existing scheduler
and executed by the existing agent loop. There is no parallel process and no
second loop.

**The coordinator run is created in `plan` mode, regardless of the campaign's
mode.** This is the load-bearing detail: the engine's own policy then refuses
`fs.patch` and `validation.run`. The restriction does not depend on the model
declining to write, nor only on `ROLE_TOOL_CEILING` in the orchestration package.
Two independent layers agree, and the inner one is the engine.

### The plan is data read back from persisted messages

The coordinator's final assistant message is persisted by the engine like any
other message. `CampaignService.onRunSettled()` reads it back, extracts the first
balanced JSON object, and compiles it. No new tool, no new `ToolName`, no preset
change, and therefore no risk to the Phase 2 mode semantics.

`compilePlan()` rejects, rather than repairs: duplicate keys, unknown
dependencies, dependencies on the same or a later wave, waves wider than the
worker cap, more than 24 tasks, and traversal paths. A rejected plan fails the
campaign with the reason recorded in `pause_reason`; it never half-materializes.
Materialization is idempotent (`hasChildren` guard) so a restart cannot duplicate
children.

### Children are runs with tasks in the existing queue

Each planned task becomes a run plus its task row, registered in `campaign_tasks`
with its wave. Ordering is expressed with `Scheduler.depend()`: explicit
`dependsOn` edges plus an implicit barrier on every task of the previous wave.
Consequently wave ordering is enforced by the same dependency machinery that
already rejects cycles — not by a bespoke scheduler.

### State and budget live in SQLite

Campaign state (`planning`, `active`, `paused`, `cancelled`, `completed`,
`failed`) is a column, checked on **every** admission. Pause therefore takes
effect at the next claim and survives restart. While `planning`, only the
coordinator may be claimed.

The campaign budget is aggregated from the existing append-only `budget_ledger`
across all member runs. Nothing new is counted and nothing is double counted.
Cost follows the Phase 2 rule: if any contributing row is unpriced, campaign cost
is `null`, never zero. Exhaustion pauses with an explicit reason, and `resume()`
refuses while the budget is still exhausted.

### Lifecycle respects the run state machine

`CampaignLifecycle` changes **task** state and returns the **runs** the caller
must control; the daemon then calls `engine.requestControl()`. The orchestration
package never drives run transitions directly, so illegal transitions such as
`blocked → paused` remain impossible. Cancel uses `Scheduler.cancel()`, which
only touches `pending`/`blocked` tasks, and reports running children for engine
cancellation.

## Consequences

- Restart safety is inherited, not re-implemented: caps come from live leases,
  state from a column, plans from persisted messages.
- A campaign cannot exceed its worker cap even if the model asks for a wider
  wave: the plan is rejected at compile time.
- The CLI reports `executionBlocked` from a real sandbox probe. A campaign can
  plan and analyse without isolation, and says so instead of pretending.
- `--budget N` on a campaign caps **tool calls**, while `--budget N` on a run caps
  tokens. This asymmetry is a wart; it is documented in `--help` and in the CLI
  code rather than hidden, because silently reinterpreting an existing flag would
  be worse.

## Not decided here

No reviewer→integrator hand-off automation, no result integration gate wired into
settlement, no per-child budget enforcement (only the aggregate), and no live
model team. The coordinator prompt asks for JSON; a real model may not comply,
and that path currently fails the campaign rather than retrying.
