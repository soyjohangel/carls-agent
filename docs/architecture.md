# CARLS architecture

Status: reflects the implemented system. Updated at each subphase boundary. Anything described as deferred is **not implemented**.

Last updated: 2026-11-04, subphase 2.0.

## Principle

One engine owns the agent loop and all durable state. Clients send commands and consume events; they never reimplement the loop and never decide permissions. Security policy lives in code and data outside the model's reach, not in prompts.

## Current shape (Phase 1, closed)

```
apps/cli ──> packages/sdk ──> packages/core (AgentEngine)
                                 │
        ┌────────────────┬───────┴────────┬─────────────────┐
        ▼                ▼                ▼                 ▼
 packages/policy   packages/tools   packages/providers  packages/sandbox
 (ASK/ACCEPT_EDITS) (dirfd-anchored)  (HTTPS Chat API)   (bubblewrap+prlimit)
        │                │                │                 │
        └────────────────┴────────┬───────┴─────────────────┘
                                  ▼
                          packages/storage
                    (SQLite WAL, artifacts on disk)
```

`packages/contracts` defines the shared Zod schemas and derives JSON Schema from them; every boundary validates against it. `packages/design` owns the palette contract consumed by the CLI.

## Execution model today

The CLI opens a `CarlsClient`, which owns a `Repository` (SQLite) and an `AgentEngine`. Execution is **foreground**: the run lives as long as the CLI process. Control commands (`status`, `approvals`, `approve`, `pause`, `cancel`) open the repository directly and do not instantiate a provider.

A run proceeds as: create → claim (lease) → reconcile → model turn → propose tools → policy evaluation → approval if required → execute → record result → checkpoint → next turn. Every effect is persisted as `proposed` before execution and `started` before the effect runs, so a crash leaves evidence rather than a silent gap.

## Trust boundaries

1. **Operator control plane** (config file, credentials, validation executable) — trusted. Config must be an operator-owned, non-hardlinked regular file outside the target workspace.
2. **Target workspace and all tool output** — untrusted data. README, AGENTS.md, palette, package scripts, tests and hooks cannot change policy or grant permissions.
3. **Remote provider** — untrusted for instructions and privacy. Only the objective and tool results are sent; the credential travels only as an Authorization header to the configured HTTPS endpoint.
4. **Validation subprocess** — arbitrary code, contained by bubblewrap with network disabled, minimal environment, read-only runtime, temporary workspace overlay and resource limits.
5. **Local state** — SQLite plus content-hashed artifacts; integrity verified by hash. Host root compromise is out of scope.

Details and residual risks: `docs/threat-model.md`.

## Storage

SQLite in WAL mode with `synchronous=FULL`, versioned transactional migrations, short transactions, and a single logical writer. Large outputs go to disk as content-addressed artifacts referenced by hash from events. No transaction is ever held across a model call, a tool execution or an approval wait.

## What changes in Phase 2

Subphase 2.1 moves ownership of the loop and of all SQLite writes into a dedicated `apps/daemon` process, exposes a token-authenticated loopback HTTP/SSE API, and turns the CLI into a client. Later subfases add a persistent scheduler with leases and fencing tokens, process supervision with orphan reconciliation, an explicit effect journal, PLAN/AUTO/YOLO presets, and budget accounting. Each lands with its own ADR and tests; none of it is implemented at the time of writing.

## Related documents

- Decisions and trade-offs: `docs/adr/`
- Threat model: `docs/threat-model.md`
- Unverified claims and limits: `docs/limitations.md`
- Operating procedures: `docs/operations.md`
- Phase 1 acceptance: `docs/phase1-acceptance.md`
- Executed evidence: `docs/evidence/`
