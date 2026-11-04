# Threat model

Originally written for Phase 1 (2026-11-03). Extended per subphase; the Phase 2 daemon/API surface is not covered until subphase 2.1 lands.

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

## Residual risks / out of scope
- Not a security audit or production guarantee. Kernel/user-namespace vulnerabilities, malicious operator config, compromised host root, and side channels are out of scope.
- Validation runtime roots are operator-trusted; a malicious runtime root can undermine containment. Do not mount HOME, SSH, AWS, GnuPG, browser profiles, keychains, Docker socket, or engine state.
- Git inventory runs read-only Git commands with hooks/external diff/textconv disabled and minimal env, but Git itself is a host binary. Target repos are not trusted.
- No universal exactly-once external effects. Interrupted validation is unknown and requires review. Patch recovery verifies before/after hashes but cannot prove arbitrary external side effects.
- No multi-user authentication, daemon, network API, browser, MCP, skills, or subagents in Phase 1.
- Live provider behavior, model availability, pricing, and endpoint compatibility remain unverified without credentials.
