# Phase 1 formal acceptance

Closed: 2026-11-04. Repository: `carls-agent`. Branch at closure: `phase-2/2.0-closure` (Phase 1 work merged to `main` at `c884316`, plus reproducibility fixes `8eb1d62`, `a51f46e`, `386cedb`).

Status vocabulary:
- **Met** — implemented and backed by an executed check.
- **Met with exception** — implemented, with a stated gap that is not closed.
- **Blocked** — cannot be verified in this environment; no success is claimed.

Environment for every "Met" row below: Debian 13 (trixie), Linux x86_64, Node 24.22.2, pnpm 12.16.1, TypeScript 5.9.3, Vitest 4.1.0, bubblewrap 0.12.0, ripgrep 14.1.1, SQLite 3.53.4 (`node:sqlite`). Results apply to that environment only.

## Acceptance table

| # | Criterion | Status | Evidence | Reproduce |
|---|---|---|---|---|
| 1 | Repository inventory and official-source research before integration decisions | Met | `docs/research/capability-matrix.md` (18 rows), `repository-snapshots.json` (9 pinned SHAs), `code-sources.json` (hashes) | `cat docs/research/capability-matrix.md` |
| 2 | Architecture decisions and threat model written | Met | `docs/adr/0001-phase1-architecture.md`, `docs/threat-model.md` | `cat docs/adr/0001-phase1-architecture.md docs/threat-model.md` |
| 3 | Strict TypeScript ESM pnpm monorepo, real JS output | Met | `tsconfig.base.json`, `pnpm-workspace.yaml`, 9 packages + `apps/cli`; build emits `dist/*.js` | `pnpm build` |
| 4 | Validated `AGENTS.md` and schema-backed `palette.json` | Met | `packages/design/palette.schema.json`, `scripts/validate-design.mjs`; contrast ratios checked | `pnpm design:validate` |
| 5 | Functional headless CLI (not a fake-command UI) | Met | `apps/cli/src/main.ts`; smoke asserts version, config schema, doctor, palette | `pnpm smoke` |
| 6 | Run/event/tool contracts validated and exposed as JSON Schema | Met | `packages/contracts`; `carls schema config`, `carls schema tools` | `node apps/cli/dist/main.js schema tools` |
| 7 | One configurable remote provider, no hardcoded model | Met with exception | `packages/providers` HTTPS Chat-Completions adapter; contract/streaming tests pass. **Live behaviour unverified** (see row 17) | `pnpm test` |
| 8 | Real model → tool → result → model loop | Met with exception | Loop exercised end-to-end with a labelled test double; real filesystem, SQLite, sandbox. Not a live model | `pnpm demo` |
| 9 | File listing, reading and search | Met | `packages/tools/src/filesystem.ts`; traversal/symlink tests | `pnpm exec vitest run tests/security/filesystem.test.ts` |
| 10 | Approval-gated patch with hash preconditions | Met | `tests/integration/vertical.test.ts` — ASK persists approval, real patch applied once | `pnpm exec vitest run tests/integration/vertical.test.ts` |
| 11 | Isolated validation execution | Met | `tests/security/sandbox.test.ts` — non-root, NoNewPrivs, minimal env, network blocked, masked secrets, discarded overlay writes, timeout kills tree | `pnpm exec vitest run tests/security/sandbox.test.ts` |
| 12 | Central ASK / ACCEPT_EDITS policy outside the prompt | Met | `tests/unit/policy.test.ts`; explicit deny precedes preset allow | `pnpm exec vitest run tests/unit/policy.test.ts` |
| 13 | SQLite WAL, migrations, transactions, audit trail | Met | `tests/unit/storage.test.ts` — `journal_mode=wal`, `synchronous=2`, idempotent migration on reopen, rollback, monotonic sequences, artifact tamper detection | `pnpm exec vitest run tests/unit/storage.test.ts` |
| 14 | Incremental streaming, complete validated tool arguments | Met | `tests/unit/sse.test.ts`, `tests/integration/streaming.test.ts` — fragmented UTF-8/CRLF, split-credential holdback, no ESC in events, complete-JSON-only tool args | `pnpm exec vitest run tests/unit/sse.test.ts tests/integration/streaming.test.ts` |
| 15 | Cancellation and safe checkpoints | Met | `tests/recovery/recovery.test.ts` — durable `cancelled`, expired approval persists `expired`, second engine rejected | `pnpm exec vitest run tests/recovery/recovery.test.ts` |
| 16 | Resume without repeating confirmed tools | Met | `tests/recovery/recovery.test.ts` — hash-verified patch recovery; drift blocks; ambiguous validation → `unknown` + blocked with exactly one `tool.started` | `pnpm exec vitest run tests/recovery/recovery.test.ts` |
| 17 | Live provider end-to-end verification | **Blocked** | No `CARLS_MODEL` / `CARLS_API_KEY` in this environment. `pnpm test:live` reports the live test as **skipped**, never passed | `pnpm test:live` |
| 18 | Independent remote CI | **Blocked** | GitHub account-level restriction: dispatch returns HTTP 422 `Actions has been disabled for this user.`; repository Actions enabled, 0 runs observed. Not bypassed | `gh workflow run ci.yml --ref main` |
| 19 | Local gate passes (lint, types, tests, build, smoke) | Met | `docs/evidence/phase1-verify.log`; 11 files / 43 tests after 2.0 additions | `pnpm verify` |
| 20 | Gate passes from a clean checkout with no build output | Met | `docs/evidence/phase1-clean-clone-verify.log`; regression test re-runs each gate after deleting `dist/` and `*.tsbuildinfo` | `bash scripts/verify-clean.sh` |
| 21 | No credentials committed | Met | `tests/security/secrets.test.ts` — tracked-path scan, gitignore assertions, credential-pattern scan, positive control | `pnpm exec vitest run tests/security/secrets.test.ts` |
| 22 | macOS / Windows support | **Blocked** | Not tested; Linux-only isolation backend. No compatibility claim | — |

## Known exceptions in detail

### Remote CI (row 18)
GitHub Actions is disabled at the account level. `.github/workflows/ci.yml` exists and is valid, but has never executed. `scripts/verify-clean.sh` is the provisional substitute. It is **not equivalent** to independent CI: it runs on the operator's host, with the operator's kernel, preinstalled system packages and network. It proves the committed tree builds and passes from a pristine clone; it does not prove the same on a fresh hosted runner. Recorded in `docs/evidence/github-ci-status.json`.

### Live provider (row 17)
The deterministic demo uses a scripted provider that lives only in `tests/`. It exercises real filesystem, SQLite, approvals, patch, bubblewrap validation, checkpoints and resume, but it does not contact a model. `pnpm test:live` is the acceptance command once credentials exist; without them the live test is reported as skipped. See `docs/limitations.md`.

## What Phase 1 explicitly does not include
Daemon, scheduler, leases, retries, process supervision beyond the validation sandbox, PLAN/AUTO/YOLO presets, budget ledger, attach/detach over a network API, triads, skills, memory, MCP, browser, computer use, web panel, broad provider matrix. None of these are implemented or claimed at Phase 1 closure.
