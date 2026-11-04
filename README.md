# CARLS Agent — Phase 1

CARLS is a headless engineering/research agent runtime. Phase 1 is a bounded vertical slice: a real model→tool→result→model loop, central approvals, symlink-safe patching, isolated validation, durable SQLite state, streaming, cancellation, checkpoints, and safe resume.

**Status:** local deterministic vertical slice verified. Live remote-provider end-to-end is **unverified** until an operator supplies credentials and an available model. This is not a chatbot UI, not a wrapper around another agent, and not the full six-phase product.

## Requirements
- Linux with unprivileged user namespaces, `bubblewrap`, `util-linux` (`prlimit`), and `ripgrep` for development/search.
- Node 24 LTS (verified with 24.22.2) and pnpm 12.16.1.
- A model available to your account via an OpenAI-compatible Chat Completions endpoint. No model is hardcoded.

## Install and verify
Requires the pinned toolchain: Node 24.22.2 (`.nvmrc`) and pnpm 12.16.1 (`packageManager`).
```bash
pnpm install --frozen-lockfile
pnpm verify          # runtime check, build, lint, typecheck, tests, smoke
```
Clean-clone reproducibility gate (requires a clean working tree):
```bash
bash scripts/verify-clean.sh
```
This clones HEAD into a temporary directory with no `node_modules`, `dist/` or `*.tsbuildinfo`, runs every gate, and fails if the tree ends up dirty. It is a **local** gate and is **not** equivalent to independent remote CI.

Live provider acceptance (real network, real credentials):
```bash
CARLS_MODEL=<model-id> CARLS_API_KEY=<credential> pnpm test:live
```
Without credentials the live test is reported as **skipped**, never passed.
Every gate (`lint`, `typecheck`, `test`, `smoke`, `demo`) builds the TypeScript project references first, so each command works on a fresh checkout where no `dist/` output exists yet.

## Configure a live provider
Export credentials in your shell; do not put them in repo files.
```bash
export CARLS_MODEL="<model-available-to-your-account>"
export CARLS_API_KEY="<secret>"
# optional: export CARLS_BASE_URL="https://api.openai.com/v1"
```
Create an operator-owned config outside the target workspace, for example `/etc/carls/config.json` or `~/.config/carls/config.json`:
```json
{
  "schemaVersion": 1,
  "provider": { "model": "REPLACE_WITH_AVAILABLE_MODEL" },
  "validation": {
    "executable": "/absolute/path/to/node",
    "argv": ["--test", "test/add.test.mjs"],
    "timeoutMs": 30000,
    "runtimeRoots": []
  }
}
```
`runtimeRoots` must name read-only runtime/toolchain directories outside the workspace and engine state. The validation executable must be outside the target workspace. Package scripts/tests are arbitrary code; the sandbox is a containment boundary, not a trust grant.

## Run
```bash
node apps/cli/dist/main.js doctor --workspace /path/to/project
node apps/cli/dist/main.js run "Inspect and fix the failing test" \
  --workspace /path/to/project --config /absolute/operator-config.json --mode ask
```
The CLI emits NDJSON with `--json`. Exit codes: `0` completed, `2` waiting approval, `3` paused, `1` blocked/failed/cancelled/error.

Approvals and resume:
```bash
node apps/cli/dist/main.js approvals --state-dir ~/.local/state/carls
node apps/cli/dist/main.js approve <approval-id> --scope once --state-dir ~/.local/state/carls
node apps/cli/dist/main.js resume <run-id> --workspace /path/to/project --config /absolute/operator-config.json
node apps/cli/dist/main.js events <run-id> --follow --json
node apps/cli/dist/main.js artifacts <run-id>
```

## Daemon (subphase 2.1)
The daemon owns the agent loop and every SQLite write. The CLI is a client and never opens the database.
```bash
node apps/cli/dist/main.js serve --workspace /path/to/project   # foreground daemon
node apps/cli/dist/main.js run "objective" --workspace /path/to/project --detach
carls attach <run-id>        # streams durable events; Ctrl-C detaches, does not cancel
carls approvals              # resolve from any client
carls cancel <run-id>        # cancellation is always explicit
```
Loopback bind only, mandatory local bearer token, no CORS. One daemon per state directory; a second start fails cleanly. A stale lock from a dead process is recovered using PID + start time + boot id.

Real-process acceptance (no credentials needed, no live model contacted):
```bash
pnpm acceptance:daemon
```

## Deterministic demo
```bash
pnpm demo            # asserts invariants, prints evidence, writes nothing
pnpm demo:evidence   # also refreshes the committed artifacts in docs/evidence/
```
The demo uses a **test-only scripted provider** under `tests/integration/demo.mjs`. Filesystem, SQLite, approvals, patch, Bubblewrap validation, checkpoints, and resume are real. Committed evidence lives in `docs/evidence/phase1-demo.json`, `phase1-demo.diff`, and `phase1-validation.json`; refresh it explicitly with `pnpm demo:evidence`. `pnpm verify` intentionally leaves those files untouched so the worktree stays clean. This does not count as live-provider verification.

## Layout
- `packages/contracts`: Zod/JSON Schema run/event/tool/approval/checkpoint contracts.
- `packages/storage`: SQLite WAL, migrations, artifacts, events, claims.
- `packages/policy`: central ASK/ACCEPT_EDITS evaluation and scoped approvals.
- `packages/tools`: anchored Linux filesystem tools and terminal sanitization.
- `packages/providers`: configurable HTTPS Chat Completions streaming adapter.
- `packages/sandbox`: Bubblewrap/prlimit validation backend.
- `packages/core`: durable agent loop and recovery.
- `packages/sdk`: operator config and headless client.
- `apps/cli`: headless CLI.
- `packages/design`: shared palette contract and terminal tokens.

## Status
Phase 1 is formally closed: see `docs/phase1-acceptance.md` for the criterion-by-criterion table, and `docs/limitations.md` for what remains unverified. Architecture: `docs/architecture.md`. Threat model: `docs/threat-model.md`.

## Deferred
Daemon/scheduler, triads/skills/memory, MCP, browser/computer use, full TUI/web panel, broad provider matrix, and release workflows are not implemented in Phase 1.
