# ADR 0001 — Phase 1 headless vertical slice

Date: 2026-11-03. Status: accepted for Phase 1.

## Decision
Use a strict TypeScript ESM pnpm monorepo on verified Node 24 LTS. One headless engine owns runs, tools, policy, storage, recovery, and events. CLI/SDK are clients. SQLite WAL/FULL with versioned migrations and transactions is the durable authority; large artifacts are hashed files on disk. No Redis/K8s/Temporal/vector/cloud dependency.

## Tradeoffs
- Node `node:sqlite` avoids a native driver build and is synchronous/transaction-friendly, but is Node-24-specific and not a distributed database.
- Foreground CLI is simpler and observable; daemon/scheduler and HTTP/SSE panel are deferred.
- Linux proc-dirfd file tools and Bubblewrap give real OS boundaries on the verified platform, but reduce portability. macOS/Windows are not claimed.
- One OpenAI-compatible Chat Completions adapter is configurable and testable; Responses API and broad provider matrix are deferred.
- Deterministic test provider enables CI without credentials but does not verify live model behavior.

## Consequences
All future clients must send commands/receive events from this engine. Security policy cannot live in prompts. Unknown cost remains unknown. Later phases require new ADRs and tests, not silent scope expansion.
