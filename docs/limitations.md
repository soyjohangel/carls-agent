# Limitations and unverified claims

This file is the authoritative list of what CARLS does **not** demonstrate. It is updated at every subphase boundary. Anything absent from the evidence in `docs/evidence/` must be treated as unverified.

Last updated: 2026-11-04, subphase 2.6 (budgets and streaming).

## Not verified

### Live integration with a model provider
No credentials are present in the development environment. The provider adapter is contract-tested and its SSE parser is unit-tested, but **no successful call to a real model endpoint has been observed**. Model availability, tool-calling behaviour, pricing, rate limits and endpoint compatibility are unknown.

Verification command when credentials exist:

```bash
export CARLS_MODEL=<a model id available to your account>
export CARLS_API_KEY=<credential>          # or OPENAI_API_KEY
export CARLS_BASE_URL=https://api.openai.com/v1   # optional, HTTPS only
pnpm test:live
```

Without those variables the live test is reported as **skipped**, never as passed. A skipped run is not evidence. The deterministic demo (`pnpm demo`) uses a scripted test double under `tests/` and does not count as live verification.

### Independent remote CI
GitHub Actions is disabled at the account level (HTTP 422 `Actions has been disabled for this user.`). The workflow file exists but has never run. `scripts/verify-clean.sh` is a **local** substitute and is not equivalent: same host, same kernel, same preinstalled system packages, same network. It cannot detect host-specific assumptions the way a fresh hosted runner would.

### Platforms
Only Linux x86_64 has been exercised. macOS and Windows are untested. The isolation backend uses bubblewrap and `prlimit`, which are Linux-specific. No cross-platform claim is made.

### Duration and stability
Phase 1 measured only short runs (seconds). Nothing measured at Phase 1 closure supports a claim of stability over hours or days. Soak testing is scheduled for Phase 2 and, when performed, will be reported with its actual duration and environment. A two-hour soak would still not demonstrate multi-day stability.

### Security posture
This is not a security audit and not a production guarantee. Out of scope: kernel and user-namespace vulnerabilities, a malicious operator config, a compromised host root, and side channels. See `docs/threat-model.md` for the residual-risk list.

## Functional limits at Phase 1 closure

- **One worker.** A durable task queue with dependencies, priority, round-robin fairness, lease fencing and retry classification exists as of 2.2. Concurrency is capped at one active worker by default; the three-worker limit is reserved for Phase 3 and not exercised.
- **Retry scope.** Provider transient failures retry with bounded backoff. Task-level retry does not re-execute confirmed tool effects; ambiguous external effects always block for review.
- **Effect guarantees.** Confirmed tools are not replayed, and patch recovery compares before/after hashes. There is no universal exactly-once guarantee. An interrupted validation command is recorded as `unknown` and blocks for human review.
- **Concurrency.** One daemon per state directory is the only writer; a second daemon fails cleanly and a second engine cannot claim an active run. `prlimit --nproc` is enforced per UID, not per sandbox.
- **Daemon authentication.** Single-operator bearer token on loopback. No TLS, no multi-user identity, no per-user authorization. Any process running as the same user can read the discovery token.
- **Process supervision.** Long-running tools are still not registered in the `processes` table, and orphan reconciliation after a daemon crash is not implemented. A tool killed with the daemon may leave children running until 2.3 lands.
- **Context.** Bounded turns and messages; no automatic compaction. Long sessions can exhaust the model context.
- **Cost.** Unknown, and reported as unknown. No price catalog is configured, so cost is never shown as zero.
- **Provider surface.** One OpenAI-compatible Chat-Completions adapter. The Responses API and other providers are not implemented.
- **Network filtering.** The provider URL filter uses a coarse special-range check, not a full egress policy.
- **Filesystem races.** Patch application is hash-preconditioned and atomic, but a non-cooperating writer can still race between check and rename. Files outside Git in a non-Git workspace are not all fingerprinted.
- **Storage.** Migrations now record checksums and the WAL checkpoint policy is explicit and tested. There are still no audit triggers, and the database must live on a local filesystem (a non-WAL journal mode is refused).

## Recovery guarantees (subphase 2.4)

CARLS does **not** claim exactly-once execution. It guarantees that a confirmed effect is never executed twice within a run, and that an effect whose outcome cannot be proven becomes `ambiguous` and is never retried automatically. Recovery rules: reads are safe to retry; patches are resolved by pre/post hash comparison only; interrupted processes are never re-run; external effects always block. Git rollback is not external undo. Recovery requires the crashed engine's lease to expire; it is never stolen.

## Modes (subphase 2.5)

Five modes exist as editable presets: PLAN (read-only; commands denied), ASK, ACCEPT_EDITS, AUTO and YOLO. Precedence is managed restrictions → explicit denies → workspace scope → user authorizations → mode preset → conservative fallback. No mode grants external effects implicitly; instructions and security configuration always escalate. A mode change is operator-only, creates a new policy revision and supersedes every pending approval. `managedRestrictions` is an input to the decision function but no organization-managed policy source is wired yet.

## Budgets (subphase 2.6)

Six dimensions are accounted per run (turns, tool calls, wall time, reported tokens, processes, disk bytes) in an append-only `budget_ledger` that keeps provider-reported, estimated and measured quantities in separate buckets. **Unknown cost is null, never zero.** Exhaustion pauses the run with a reason; an operator can raise a limit and resume. Limits are enforced per run; per-task limits, model price tables and filesystem disk quotas are not implemented.

## Orchestration (subphase 3.1 slice)

Campaign contracts (`TaskSpec`, `WorkerResult`, `ExecutionEvidence`), the complexity router, campaign admission control, permission intersection and evidence-based result validation are implemented and deterministically tested. Specialists are ordinary scheduler tasks; concurrency caps are counted from persisted leases and survive restart.

Campaigns are now wired into the daemon (3.1b): the coordinator runs as an ordinary run forced into `plan` mode, its persisted plan becomes child runs and tasks in the existing scheduler, pause/cancel/resume propagate, and the aggregated campaign budget pauses on exhaustion. The CLI exposes `carls campaign start|status|tasks|pause|resume|cancel` with versioned JSON.

The evidence gate is now connected (3.1c): a child task is completed only when its `WorkerResult` is structurally valid and its claims are corroborated by the invocation journal; rejected results are persisted, never integrated, and pause the campaign for review.

3.1d closes the three contract gaps. `commandsRun` is claimed by `callId` (with explicit migration of already-persisted `invocationId` results); integration is admitted only against a **persisted favourable review verdict** authored by a different task and run, so a missing verdict makes the campaign wait instead of advancing; and each child gets a bounded share of the campaign budget, enforced by the engine on the child's own run, with the stop recorded on the campaign.

**Not yet done:** no `campaignId` on events and no aggregated campaign stream; a real model that does not return valid JSON fails the campaign instead of retrying; no live-model team. A deterministic test proves the coordination system, **not** the quality of a real model team. 3.2-3.6 are not started.

## Soak (2 h, commit `2fa52de`)

A 7200 s exclusive soak completed **VALID/PASS**: 18 357 iterations, 0 failures, 0 stalls, descriptors flat, RSS plateaued. Event latency p50 drifted 69 → 118 ms as state grew to 434 MiB, consistent with the absent retention policy. It proves bounded durability on one host with **no model contacted** — not multi-day endurance and not real-model quality. See `docs/evidence/phase3-soak-2h.md`.

Open harness items found while measuring: the soak defaults to `os.tmpdir()` for unbounded state (on this host `/tmp` is a 992 MiB tmpfs, which consumed RAM and forced an aborted first attempt); `LOCK_PATH` also derives from `tmpdir()`, so changing `TMPDIR` silently breaks mutual exclusion with the gates; and SIGTERM does not run the soak's cleanup, leaving an orphaned daemon and a stale lock. None were patched mid-measurement.

## Credential handling (recorded exception)

**Update (3.1b):** the remote host's credential copy was destroyed and verified gone, and this host's token was moved to `GH_CONFIG_DIR=/tmp/.carls-gh` (0600), outside the persisted snapshot path. A sandbox restart was observed to restore `~/.config/gh/hosts.yml` with mode **0644** and to strip executable bits, so relying on `chmod 600` inside the workspace is not safe here. The ShareLLM key remains **unrotated** by operator choice and must be treated as compromised.

Historically, the `gh` OAuth token was stored on disk by `gh` itself (`~/.config/gh/hosts.yml`). An earlier Phase 2 claim that it was "never written to disk" was **incorrect** and is retracted in `docs/phase2-acceptance-addendum.md`. The token was also transmitted to a remote host to unblock a private clone; current rules forbid that. The operator elected to record it as an accepted exception rather than rotate. The remote host is excluded from Phase 3.

The ShareLLM key used for the opt-in annex was pasted into chat by the operator and is therefore exposed in conversation history; it should be rotated. It was never committed, and the temporary 0600 file outside the workspace was destroyed after use.

## Not implemented (and therefore not claimed)

Triads/specialized-agent execution end to end, skills, memory, research subsystem, MCP, browser automation, computer use, web panel, full TUI, multi-user authentication, TLS, Unix-socket transport, external-effect adapters, organization-managed policy source, approval delegation, per-task budget limits, model price tables, disk quotas, state retention policy, release workflows.

Remote CI remains blocked at the account level (HTTP 422); local gates are not independent CI. Live-provider end-to-end remains unverified.
