# ADR 0003 — Daemon ownership, storage guarantees and API surface (subphase 2.1)

Date: 2026-11-04. Status: accepted.

## Context

Phase 1 ran the engine inside the CLI process. Closing the terminal ended the run, approvals could only be resolved by a process that opened SQLite directly, and there was no way to observe a run from a second client. Phase 2 requires runs that outlive their clients and survive crashes.

Allowing several processes to write SQLite would make effect ordering and lease enforcement unenforceable, so ownership had to move before any scheduler work.

## Decision

### Ownership
1. **One daemon per state directory** owns the agent loop and every SQLite write. `apps/daemon` holds the `CarlsClient`; HTTP handlers call the runtime and never touch the repository.
2. **The CLI is a client.** It no longer depends on `@carls/storage` or `@carls/core`. Every command is an HTTP request; events arrive over SSE. If no daemon is running, `carls run` starts a detached one and says so.
3. **File lock with proven identity.** `daemon.lock` records PID, kernel start ticks, boot id, token and workspace. A lock is only stolen when the holder is provably gone; PID reuse and reboot are detected by comparing start ticks and boot id. Recovery is serialised through a mutex directory so two starters cannot both believe they won.

### Storage
4. **`synchronous=FULL` with WAL.** A committed transaction must survive both process death and power loss, because the effect journal is the recovery contract. `NORMAL` can lose the last commits on power loss; that is unacceptable here. The throughput cost is accepted.
5. **Per-connection pragmas.** `foreign_keys` and `busy_timeout` are set on every open, including read-only connections, because both default off/zero per connection. `busy_timeout` is configurable and validated.
6. **Explicit WAL policy.** `wal_autocheckpoint` defaults to 256 pages; the runtime additionally attempts a `PASSIVE` checkpoint every 512 committed write transactions and a `TRUNCATE` checkpoint at idle shutdown. `PASSIVE` never blocks the writer or readers. A test writes ~6 MB across 1500 transactions and asserts the WAL stays under 4 MB, then truncates below 128 KB.
7. **Refuse non-WAL databases.** If `journal_mode` is not WAL the connection fails immediately, which is how an unsupported network filesystem is surfaced rather than silently tolerated.
8. **Additive migration.** `002_phase2_daemon.sql` only adds tables and columns. A Phase 1 database migrates in place; a test builds a real Phase 1 database, migrates it, and asserts legacy rows and conservative defaults survive. Migrations are transactional and record a checksum.
9. **Short transactions only.** No transaction spans a model call, tool execution or approval wait. Text deltas are not one transaction per token.

### API
10. **Loopback only, token required.** The daemon binds `127.0.0.1`; there is deliberately no remote-bind flag in this phase. Every request needs a bearer token compared in constant time. Any `Origin` header is rejected, so a browser page cannot drive the daemon.
11. **Versioned contract.** `@carls/contracts/api` defines Zod schemas for every request and response, exposed as JSON Schema via `carls schema api`. Responses are `{ apiVersion, ok, data }` or `{ apiVersion, ok: false, error }`.
12. **Discovery record.** `daemon.json` in the 0700 state directory holds the endpoint and token at mode 0600. It is removed on ordered shutdown and ignored if the recorded PID is dead or from another boot.
13. **Detach is not cancel.** Closing an SSE connection ends only that stream. Cancellation is an explicit command.
14. **Start without credentials.** The daemon must serve `status`, `approvals` and `doctor` even with no API key. When no credential exists the runtime installs an explicit `UnconfiguredProvider` that fails any model call with the recorded reason. It never fabricates a response, and `liveProviderVerified` is always `false`.

### Mode changes
15. **Operator-only, audited, new revision.** `changeMode` rejects `engine`/`model` actors, requires a reason, creates a new `policy_revision`, and emits `policy.changed` plus `mode.changed`. Approvals bound to the previous revision cannot silently widen.

## Alternatives considered

- **Keep the CLI writing SQLite for control commands.** Rejected: two writers make lease fencing and effect ordering unenforceable.
- **`synchronous=NORMAL` for speed.** Rejected: losing the last committed effect records after power loss would break recovery guarantees.
- **Unix socket only.** Deferred: a loopback TCP port with a token is simpler to test and to consume from the CLI; the transport field in the discovery record leaves room for a socket later.
- **Auto-resume on every approval.** Rejected as a default: only an idle `waiting_approval` run auto-resumes. Anything else requires an explicit resume so an approval cannot widen an in-flight action.
- **Allow remote bind with a flag.** Rejected for this phase: no multi-user authentication or TLS exists yet.

## Consequences

- A run now survives its client and a daemon restart, verified with real OS processes including `SIGKILL`.
- Clients must handle a daemon that is starting, unreachable, or serving a different workspace; the CLI reports each case explicitly.
- The daemon is a long-lived process holding credentials in its environment. The state directory and discovery file are owner-only; the token never appears in events (tested).
- `FULL` synchronous mode costs write throughput. This is a deliberate durability trade.
- Still absent after 2.1: scheduler, leases/fencing enforcement, retry classification, process supervision and orphan reconciliation, effect-journal recovery states, PLAN/AUTO/YOLO, budget ledger enforcement. The schema has room for them; no behaviour is claimed.
