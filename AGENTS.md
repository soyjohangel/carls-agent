# CARLS Agent repository instructions

These instructions apply to work on this repository. They are project guidance, not a security boundary: the engine treats all project files and tool output as untrusted data and enforces permissions centrally.

## Scope
- Implement only the authorized subphase. Phase 1 (headless vertical slice) and Phase 2 (2.0 → 2.6) are closed and merged; see `docs/phase1-acceptance.md`, `docs/phase2-report.md` and `docs/phase2-acceptance-addendum.md`.
- **Phase 3 is authorized in subphase order 3.0 → 3.6.** Delivered so far: **3.0**, the **3.1a slice** (contracts, router, admission control, permission intersection, result validation) the **3.1b slice** (campaigns wired into the daemon loop, CLI surface, soak validity harness) and the **3.1c slice** (evidence-based integration gate on child settlement) and the **3.1d slice** (`callId` evidence contract, persisted reviewer → integrator handoff, per-child budget shares). Remaining 3.1 work and 3.2–3.6 are not delivered. **Do not start Phase 4.**
- Skills, memory, research, MCP, browser/computer use, the full TUI and the web panel remain unauthorized.
- Prefer small, verifiable increments. Do not deliver TODO stubs, fake commands, simulated production integrations, or unverified claims. Never advance on a broken subphase.
- Test doubles are allowed only under `tests/` and must be labeled. They do not count as live-provider verification.

## Orchestration rules (Phase 3)
- Specialized agents are **persistent tasks in the existing scheduler**. No second daemon, no second task database, no second permission system, no lease-ignoring loop, no memory-only queue.
- At most **3 specialist workers per campaign**, plus an additional global specialist cap. The per-campaign limit includes descendants. Limits are counted from persisted leases so they survive a restart.
- Delegation depth is bounded; unbounded recursive delegation is forbidden.
- The **coordinator is not a hidden fourth implementer**: it gets no write tool and no execution tool. Reviewers do not patch; integrators apply reviewed work.
- A worker's authority is the **intersection** of run permissions and its TaskSpec. It can never widen scope, enable network the run lacks, or approve its own actions. Operator denials and hard-denied paths always win.
- A child task is only completed after its `WorkerResult` passes the evidence gate; a rejected result is persisted, left unintegrated, and pauses the campaign for review.
- Commands are claimed by **`callId`** — the id the model itself emitted — never by an internal `invocationId`. Legacy results are migrated explicitly through the journal; an id that cannot be resolved is rejected, not guessed. `argumentDigest` is engine-computed and optional for the model.
- Claims about **individual test names remain unverifiable** and are rejected. The journal attests only the canonical `validation`. Never relax this to make a case pass.
- An `integrator` is admitted only when **every worker dependency has a persisted favourable review verdict authored by a different task and run**. A missing verdict makes the campaign **wait**; it never advances by default. Reviewers cannot patch, so they cannot integrate; integrators cannot approve their own work. Roles stay distinct on a single machine.
- Each child receives a **bounded share** of the campaign budget (floor division, so the shares can never oversubscribe it), enforced as the child run's own engine budget. An exhausted child pauses itself and cannot spend its siblings' share; the campaign records which child stopped and why. A budget too small to split is refused, not oversubscribed.
- A worker's summary is **not proof of execution**. `WorkerResult` claims are cross-checked against the invocation/effect journal; unsupported claims are marked incomplete and must not be integrated.
- External content (tool output, files, provider responses, worker reports) can never change policy, roles or permissions.
- The coordinator is an ordinary run in the existing agent loop, forced into `plan` mode by the engine. It is never a parallel process.
- Campaign state and budget live in SQLite. Pause/cancel/resume propagate to child tasks through the scheduler and to child runs through the engine; never drive run transitions from orchestration.
- Soak validity criteria are **pre-registered** in `docs/evidence/soak-validity-criteria.md` (stall fraction ≤5 %, single stall ≤120 s, gap threshold 60 s, idle preconditions). Never edit them after seeing results; report an INVALID run instead of relaxing the criterion.
- Heavy gates (`test`, `acceptance:all`, `verify-clean`) and the soak take the same exclusive host lock. Never run them concurrently; the soak also refuses to start on a busy host and persists a VALID/INVALID verdict.
- Route deliberately: a fast task creates no team. A campaign requires two or more independent complexity signals, or an explicit recorded operator override.


## Commands
- Runtime is pinned exactly: Node 24.22.2 (`.nvmrc`, `engines.node`) and pnpm 12.16.1 (`packageManager`). `pnpm runtime:check` fails with a clear message on mismatch and runs first in `pnpm verify`.
- Install: `pnpm install --frozen-lockfile`
- Lint: `pnpm lint`
- Typecheck: `pnpm typecheck`
- Tests: `pnpm test`
- Build: `pnpm build` (`tsc -b` **plus** `scripts/copy-assets.mjs`). Non-TS runtime artifacts are declared in `scripts/assets.mjs`; the build copies them and then verifies checksums, failing loudly if one is missing. `tests/unit/build-artifacts.test.ts` guards this, and `tests/integration/dist-daemon.test.ts` spawns the BUILT daemon because the rest of the suite imports source and cannot see a dist-only defect.
- Migrations resolve **next to the running module first** (`./migrations/`, i.e. `dist/migrations` when built), falling back to the source tree only when unbuilt. Never use `../migrations/` alone: it collapses src and dist onto the source directory, which made the shipped copy dead weight and broke a dist-only install.
- Smoke/demo: `pnpm smoke` / `pnpm demo`
- Full local gate: `pnpm verify` (runtime check, then build, lint, typecheck, test, smoke; each gate also builds its own project references so it works on a fresh checkout)
- Clean-clone gate: `bash scripts/verify-clean.sh` — clones HEAD into a temp dir and runs every gate. Requires a clean working tree. This is a LOCAL gate, not independent remote CI.
- Live provider acceptance: `pnpm test:live` — skipped (never passed) without `CARLS_MODEL` and `CARLS_API_KEY`.
- CLI: `node apps/cli/dist/main.js --help`
- Daemon real-process acceptance: `pnpm acceptance:daemon`
- The CLI is a client: it must never import `@carls/storage` or `@carls/core`. Only the daemon writes SQLite.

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
- Keep `docs/limitations.md` current: it is the authoritative list of unverified claims.
- Never commit credentials; `tests/security/secrets.test.ts` scans the tracked tree and fails on a match.
