# Phase 1 report — CARLS Agent

Date: 2026-11-03. Branch: `phase/1-vertical-slice`. Baseline: empty commit `3e2364c` on `main`.

Repository: https://github.com/carlscodev/carls-agent (private). PR: https://github.com/carlscodev/carls-agent/pull/1 (merged). Implementation commit: `bcc03e7`; merge commit: `c884316`.

## Acceptance status
**Achieved locally:** repo inventory/research; strict pnpm TypeScript ESM monorepo; validated AGENTS.md/palette.json; headless CLI; run/event/tool contracts; configurable remote provider adapter; real model→tool→result→model loop with a test-only scripted provider; file list/read/search; approval-gated patch; isolated validation; ASK/ACCEPT_EDITS; SQLite WAL/audit; incremental streaming; cancellation; checkpoints; safe resume without repeating confirmed tools; deterministic vertical demo and evidence.

**Blocked / unverified:** live remote-provider end-to-end (no API credentials/model supplied); remote CI execution (GitHub account-level Actions restriction: workflow dispatch returned HTTP 422 “Actions has been disabled for this user”; repository Actions are enabled but no runs were observed); macOS/Windows support; production/security audit; full six-phase product. Later-phase features are not built or claimed.

## Technical decisions and tradeoffs
See `docs/adr/0001-phase1-architecture.md`. One engine, headless clients, SQLite WAL/FULL, hashed disk artifacts, Linux proc-dirfd file tools, Bubblewrap/prlimit validation, one HTTPS Chat Completions adapter, central policy outside prompts. Tradeoffs: Linux/Node-24 specificity, foreground-only execution, no distributed scheduler, no broad provider matrix, deterministic CI provider does not prove live model behavior.

## Sources / initial matrix
`docs/research/capability-matrix.md`, `repository-snapshots.json`, `code-sources.json`. Official docs and nine pinned public repos were consulted on 2026-11-03. No upstream implementation was copied. “AIR Agent” was ambiguous and not invented.

## Actual files
Engine packages: `contracts`, `storage`, `policy`, `tools`, `providers`, `sandbox`, `core`, `sdk`, `design`; `apps/cli`; migrations; scripts; tests; CI workflow; AGENTS.md; palette.json; docs/evidence. Fetched third-party reference code is workspace-only and gitignored.

## Executable vertical slice
```bash
pnpm install --frozen-lockfile
pnpm verify
pnpm demo
node apps/cli/dist/main.js --help
```
Live run requires operator config and credentials as documented in README.md.

## Real verification results
Command: `pnpm verify` (lint, typecheck, unit/integration/security/recovery/streaming tests, build, smoke/demo). Result: **passed** locally on the phase branch and again on merged `main`. Full logs: `docs/evidence/phase1-verify.log`, `docs/evidence/phase1-verify-main.log`. Remote CI status: `docs/evidence/github-ci-status.json` (rechecked 2026-11-04: still HTTP 422, account-level restriction unchanged).
- Tests: 9 files, 38 tests passed.
- Lint: ESLint max-warnings=0 passed.
- Typecheck: strict project + tests passed.
- Build: TypeScript project build + migration asset copy passed.
- Smoke: CLI version/schema/doctor, palette contrast/schema, deterministic demo passed.
- Palette contrast: dark text 15.81, muted 8.20, accent 9.51, success 9.81, warning 10.52, danger 8.62; light 14.56, 5.70, 5.81, 6.09, 6.53, 6.73.

## Approval / patch / test demo
`docs/evidence/phase1-demo.json`: completed run, two allowed approvals (`fs.patch`, `validation.run`), five completed invocations, one patch start, validation exit code 0, checkpoint nextAction `done`, 97 events, secret sentinel absent from events. Diff: `phase1-demo.diff`. Validation output: `phase1-validation.json`. Provider is explicitly `scripted-test-double`; `liveProviderVerified:false`.

## Checkpoint / resume evidence
Integration tests verify same-run resume, one patch start, matching tool messages, checkpoint `done`, external concurrent-edit block, started-patch hash reconciliation without replay, ambiguous validation block, expired approval persistence, active-lease exclusion, and durable cancellation. Demo checkpoint sequence 16, nextAction `done`.

## Clean-checkout verification
Verified from a fresh `git clone` of the pushed `main` (commit `a51f46e`), with `pnpm install --frozen-lockfile` and no pre-existing `dist/`:
- `pnpm verify`: passed (lint, typecheck, 38 tests, build, smoke/demo); log `docs/evidence/phase1-clean-clone-verify.log`.
- Worktree after verify: clean (no files created or modified).
- Standalone `pnpm lint` and standalone `pnpm test`, each after deleting all `dist/` and `*.tsbuildinfo`: both passed.

This reproduced and then closed a real defect: the original gate order ran type-aware lint/tests before the TypeScript project references were emitted, which failed on a fresh checkout. Fixed in `a51f46e`.

## Reproducibility
`pnpm verify` and `pnpm demo` assert the demo invariants (single patch start, real validation exit 0, both effects approved, final checkpoint `done`, no secret in the event log) without rewriting committed evidence. A smoke guard hashes `docs/evidence/phase1-demo.*` and `phase1-validation.json` before/after the demo and fails if they change, so the verification gate leaves the worktree clean. Refresh artifacts explicitly with `pnpm demo:evidence`.

## Risks / limitations
See `docs/security/threat-model.md` and `docs/operations.md`. Not production-ready or audited. Live provider, cost, model compatibility, and remote acceptance remain unknown. No universal exactly-once. Linux only. No daemon/TUI/web/MCP/browser/skills/memory/subagents.

## Next phase boundary
Do not proceed to daemon/scheduler, triads, skills/memory, MCP/browser/computer use, full TUI/web, or broad providers without explicit authorization and new acceptance criteria.
