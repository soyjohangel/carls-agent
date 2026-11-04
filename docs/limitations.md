# Limitations and unverified claims

This file is the authoritative list of what CARLS does **not** demonstrate. It is updated at every subphase boundary. Anything absent from the evidence in `docs/evidence/` must be treated as unverified.

Last updated: 2026-11-04, subphase 2.0 (Phase 1 formal closure).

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

- **Foreground only.** Closing the CLI ends the run. There is no daemon, no attach/detach and no scheduler.
- **Effect guarantees.** Confirmed tools are not replayed, and patch recovery compares before/after hashes. There is no universal exactly-once guarantee. An interrupted validation command is recorded as `unknown` and blocks for human review.
- **Concurrency.** One logical writer; a second engine cannot claim an active run. `prlimit --nproc` is enforced per UID, not per sandbox.
- **Context.** Bounded turns and messages; no automatic compaction. Long sessions can exhaust the model context.
- **Cost.** Unknown, and reported as unknown. No price catalog is configured, so cost is never shown as zero.
- **Provider surface.** One OpenAI-compatible Chat-Completions adapter. The Responses API and other providers are not implemented.
- **Network filtering.** The provider URL filter uses a coarse special-range check, not a full egress policy.
- **Filesystem races.** Patch application is hash-preconditioned and atomic, but a non-cooperating writer can still race between check and rename. Files outside Git in a non-Git workspace are not all fingerprinted.
- **Storage.** No migration checksums and no audit triggers yet. WAL checkpoint policy is not yet explicit.

## Not implemented (and therefore not claimed)
Daemon, scheduler, leases/fencing, retry classification, loop detection, process supervision and orphan reconciliation, PLAN/AUTO/YOLO presets, budget ledger, HTTP/SSE API, attach/detach, triads, skills, memory, MCP, browser automation, computer use, web panel, TUI, multi-user authentication, release workflows.
