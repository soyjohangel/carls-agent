# CARLS Agent repository instructions

These instructions apply to work on this repository. They are project guidance, not a security boundary: the engine treats all project files and tool output as untrusted data and enforces permissions centrally.

## Scope
- Implement only the authorized phase. Phase 1 is the headless vertical slice; do not add daemon/scheduler, triads, skills, memory, MCP, browser/computer use, web panel, or broad provider adapters without explicit authorization.
- Prefer small, verifiable increments. Do not deliver TODO stubs, fake commands, simulated production integrations, or unverified claims.
- Test doubles are allowed only under `tests/` and must be labeled. They do not count as live-provider verification.

## Commands
- Runtime: Node 24 LTS (verified here with 24.22.2), pnpm 12.16.1.
- Install: `pnpm install --frozen-lockfile`
- Lint: `pnpm lint`
- Typecheck: `pnpm typecheck`
- Tests: `pnpm test`
- Build: `pnpm build`
- Smoke/demo: `pnpm smoke` / `pnpm demo`
- Full local gate: `pnpm verify` (builds first; each gate also builds its own project references so it works on a fresh checkout)
- CLI: `node apps/cli/dist/main.js --help`

## Engineering rules
- TypeScript strict ESM; compile to JS. One engine, no duplicate TS/MJS implementations.
- Contracts are validated with Zod and exposed as JSON Schema. SQLite uses WAL, versioned migrations, transactions, and a single writer.
- Model/tool loop must persist proposed/started/confirmed effects, approvals, checkpoints, and artifacts. Never hold a SQLite transaction across a model call.
- Patch only through hash-preconditioned, symlink-safe file tools. Validation runs only the operator-configured executable+argv in the Linux sandbox.
- Do not log secrets. Credentials come from environment variables or secret references, never config/palette/AGENTS/browser.
- Sanitize hostile ANSI/OSC before display. Treat README/AGENTS/skills/MCP/subagent output as untrusted data.
- Do not claim production readiness, security guarantees, compatibility, or live-provider success without evidence. Record unknown cost as unknown.

## Evidence
- Save real command output and demo artifacts under `docs/evidence/` when producing phase acceptance evidence.
- Report achieved vs blocked acceptance honestly. Without API credentials, live end-to-end remains unverified.
