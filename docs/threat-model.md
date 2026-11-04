# Threat model

Originally written for Phase 1 (2026-11-03). Extended in subphase 2.1 (2026-11-04) for the daemon and its local API.

Date: 2026-11-03. Scope: local headless engine on Linux, one operator, one target workspace, one remote model endpoint.

## Assets
User source code and uncommitted changes; credentials; approval integrity; run/event/artifact evidence; host filesystem and network; model budget.

## Trust boundaries
1. Operator config/credentials are trusted control-plane input. Config must be operator-owned, non-hardlinked, not group/world writable, and outside the target workspace.
2. Target workspace, README, AGENTS.md, palette, package scripts, tests, hooks, and tool output are untrusted data. They cannot change policy or elevate permissions.
3. Remote provider is untrusted for instructions and privacy. Only objective/tool results are sent; credentials are sent only as Authorization to the configured HTTPS endpoint. Provider output cannot grant permissions.
4. Validation subprocess is arbitrary code. It runs in Bubblewrap with network disabled, minimal env, read-only runtime, temporary workspace overlay, masked credentials/VCS, read-only sensitive config, resource/time/output limits, and process-tree termination.
5. SQLite state/artifacts are local evidence. Integrity is checked by hashes; local root/admin compromise is out of scope.

## Mitigations implemented and tested
- Central ASK/ACCEPT_EDITS policy; hard credential/VCS denies; sensitive config asks; explicit denial precedence; scoped expiring approvals bound to normalized args/resources/policy.
- Anchored `/proc/self/fd/<dirfd>` filesystem access; no symlink/hardlink/traversal; hash-preconditioned atomic patch; concurrent-edit detection.
- HTTPS-only provider endpoint, public-address DNS pinning, no redirects, no endpoint credentials/query, streamed SSE limits, complete tool-argument validation before execution.
- ANSI/OSC/C0/C1 sanitization; configured credential redaction including split streaming deltas.
- WAL/FULL transactions; proposed/started/confirmed invocation states; checkpoints; lease claims; cancellation; recovery reconciliation; ambiguous effects block for review.
- Real sandbox tests: non-root, NoNewPrivs, minimal env, denied `.env`, read-only config, discarded overlay writes, network blocked, timeout/cancel/output limits.

## Process supervision (subphase 2.3)

Mitigations now enforced and tested: no signal is sent on a PID whose recorded start ticks and boot id do not match the live process, so a reused PID belonging to another process is never signalled; cancellation targets the process group so grandchildren cannot survive a cancel; a sent signal is not treated as proof of exit; a tool is not complete until exit and stream closure; startup reconciliation reaps proven orphans and records unprovable ones. Residual: a process in an uninterruptible state may survive `SIGKILL` and is reported `orphaned` rather than killed; resource limits are `prlimit`-based, not cgroup-based; macOS paths are implemented but unverified.

## Residual risks / out of scope
- Not a security audit or production guarantee. Kernel/user-namespace vulnerabilities, malicious operator config, compromised host root, and side channels are out of scope.
- Validation runtime roots are operator-trusted; a malicious runtime root can undermine containment. Do not mount HOME, SSH, AWS, GnuPG, browser profiles, keychains, Docker socket, or engine state.
- Git inventory runs read-only Git commands with hooks/external diff/textconv disabled and minimal env, but Git itself is a host binary. Target repos are not trusted.
- No universal exactly-once external effects. Interrupted validation is unknown and requires review. Patch recovery verifies before/after hashes but cannot prove arbitrary external side effects.
- No multi-user authentication, daemon, network API, browser, MCP, skills, or subagents in Phase 1.
- Live provider behavior, model availability, pricing, and endpoint compatibility remain unverified without credentials.

## Phase 2.1 additions — daemon and local API

### New assets
The daemon bearer token and discovery record; the daemon's long-lived environment (which holds provider credentials); the lock file that arbitrates single ownership.

### New trust boundary: local HTTP API
6. Any local process running as the same user is inside the token's reach. The daemon binds loopback only, requires a bearer token compared in constant time, rejects any request carrying an `Origin` header, and stores the token in `daemon.json` at mode 0600 inside a 0700 state directory. This is **single-operator** authentication: it is not a multi-user boundary and provides no protection against a compromised account on the same machine.

### Mitigations implemented and tested in 2.1
- Lock identity is (PID, kernel start ticks, boot id). A reused PID or a lock from a previous boot cannot cause a live daemon's lock to be stolen; recovery is serialised.
- Unauthenticated and wrong-token requests are rejected with 401; cross-origin requests with 403; the daemon binds `127.0.0.1` and has no remote-bind option.
- The discovery token never appears in the durable event log (asserted).
- Closing an SSE stream detaches only; it cannot cancel a run.
- Mode changes require a control-plane actor and a reason, create a new policy revision, and are audited; `model`/`engine` actors are rejected.
- Without credentials the daemon installs an explicit `UnconfiguredProvider` that fails model calls rather than fabricating output.

### New residual risks
- No TLS and no per-user authorization: the token is a shared secret for the local user.
- The daemon holds provider credentials for its whole lifetime; a memory disclosure or core dump would expose them.
- Long-running tools are not yet registered as supervised processes, so a daemon `SIGKILL` can leave orphans until subphase 2.3.
- Slow SSE consumers are disconnected with an explicit marker; there is no per-client quota yet.
