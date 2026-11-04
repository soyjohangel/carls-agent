# CARLS architecture

Status: reflects the implemented system. Updated at each subphase boundary. Anything described as deferred is **not implemented**.

Last updated: 2026-11-04, subphase 2.6.

## Principle

One engine owns the agent loop and all durable state. Clients send commands and consume events; they never reimplement the loop and never decide permissions. Security policy lives in code and data outside the model's reach, not in prompts.

## Shape at Phase 1 closure (superseded by 2.1 below)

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

## Current shape (subphase 2.1)

```
carls CLI ──HTTP/SSE──> apps/daemon (owns loop + all SQLite writes)
 (no SQLite)                 │  daemon.lock  (pid + start ticks + boot id)
                             │  daemon.json  (loopback URL + token, 0600)
                             ▼
                        DaemonRuntime ──> CarlsClient ──> AgentEngine
                             │
                             ▼
                        packages/storage (WAL, synchronous=FULL)
```

The CLI has no dependency on `@carls/storage` or `@carls/core`. It discovers the daemon through `daemon.json`, or starts a detached one. Requests and responses are validated by `@carls/contracts/api`; `carls schema api` prints the JSON Schema.

**Ownership.** Exactly one daemon per state directory. The lock is only recovered when the holder is provably dead (PID liveness plus kernel start ticks plus boot id), so a reused PID never causes a steal.

**Durability.** WAL with `synchronous=FULL`; per-connection `foreign_keys` and `busy_timeout`; passive WAL checkpoints every 512 write transactions and a truncating checkpoint at shutdown. Migration `002` is additive and tested against a real Phase 1 database.

**Security surface.** Loopback bind only, mandatory bearer token compared in constant time, `Origin` rejected, discovery file mode 0600 inside a 0700 directory. Closing a stream detaches; it never cancels.

**No credentials.** The daemon still starts and serves control commands. Model calls then fail through an explicit `UnconfiguredProvider`; nothing is fabricated and `liveProviderVerified` stays false.

## Admission and recovery (subphase 2.2)

`packages/scheduler` owns admission. Runs become durable tasks; the daemon drains the queue under a concurrency limit (one by default, hard cap three). Each claim issues a lease with a monotonically increasing `epoch`; every worker write is fenced inside the same transaction that checks the lease, so a worker that lost ownership cannot record results. Provider failures are classified transient/permanent/ambiguous; transient ones retry with capped exponential backoff and bounded `Retry-After`, ambiguous ones block for review. Loop detection is derived from durable invocation history, so a loop spanning resumes is still caught and pauses the run. The queue is observable at `GET /v1/tasks`.

## Process supervision (subphase 2.3)

Each supervised command is registered with pid, pgid, kernel start ticks and boot id before it can produce further effects. Signals go to the process **group** and only after the recorded identity is proven against the live process; identity is re-checked before escalating to `SIGKILL`. A process is finished only once it has exited **and** its streams have closed. On startup the daemon reconciles active records: proven orphans are reaped group-wide, unprovable identities are marked `lost` without any signal. Context output stays bounded while full output is spooled to disk for the artifact. `doctor` reports the real platform support and isolation backend.

## Effect journal (subphase 2.4)

Every effectful invocation journals `started` plus an idempotency key **before** the effect, and `confirmed` only after the effect is observed, in the same transaction as its result. States are `proposed → approved|denied → started → confirmed|failed|ambiguous`. Recovery resolves an interrupted effect by evidence: reads retry, patches compare pre/post hashes, processes are never re-run, external effects always block. Effect identity excludes the model's call id, so re-proposing the same mutation is refused with `effect.skipped`. Checkpoints are written only at safe boundaries, and resume blocks if the workspace changed externally.

## Modes and approvals (subphase 2.5)

`packages/policy/presets.ts` holds the five mode presets as data (`PRESET_VERSION = 2`) plus a single `decide()` precedence function: managed restrictions → explicit denies → workspace scope → user authorizations → mode preset → conservative fallback. External effects are denied implicitly in every mode. Approvals are durable, bound to the normalized argument digest, resources and policy revision, and carry a TTL; states are pending/allowed/denied/expired/superseded. An operator mode change creates a new policy revision and supersedes all pending approvals with an audit event each.

## Budgets and streaming (subphase 2.6)

`BudgetLedger` appends rows to `budget_ledger` with an explicit source (`provider-reported` / `estimated` / `measured`) and aggregates them into separate buckets. A single `checkBudget()` gate warns at 80 % once per dimension and **pauses** on exhaustion with a checkpoint; `increaseBudget` is operator-only, monotonic and audited, and the daemon re-enqueues the paused run. Cost is `null` with `costKnown: false` unless every token row is priced. SSE delivers a snapshot then ordered event ids, resumes from `Last-Event-ID`, and bounds slow consumers by disconnection; closing a stream never cancels a run. `steer` records guidance without cancelling.

## Still deferred after 2.6
Cgroup accounting and orphan reconciliation, effect-journal recovery states, PLAN/AUTO/YOLO presets, budget ledger enforcement, attach/detach budget warnings, triads, skills, memory, MCP, browser, computer use, web panel. The schema reserves space for several of these; no behaviour is claimed.

## Related documents

- Decisions and trade-offs: `docs/adr/`
- Threat model: `docs/threat-model.md`
- Unverified claims and limits: `docs/limitations.md`
- Operating procedures: `docs/operations.md`
- Phase 1 acceptance: `docs/phase1-acceptance.md`
- Executed evidence: `docs/evidence/`
