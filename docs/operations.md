# Phase 1 operations

## State and evidence
Default state: `$XDG_STATE_HOME/carls` or `~/.local/state/carls`. Keep it outside every target workspace and validation runtime root. SQLite holds runs/events/approvals/checkpoints; `artifacts/` holds hashed diffs, outputs, inventories, reports. Do not edit state by hand. Use CLI commands.

## Approvals
`once` binds to one invocation; `run` and `workspace` still require exact action, normalized argument digest, resources, policy revision, and unexpired TTL. Denials take precedence. ACCEPT_EDITS does not authorize arbitrary shell, security config, mass deletion, or validation.

## Resume and recovery
Resume the same run id with the original workspace/config/profile. Confirmed tools are not replayed. Started patches reconcile by before/after hash; ambiguous effects become `unknown` and block. External checkpoint drift blocks for review. Cancel is explicit; a disconnected client does not cancel a run.

## Budgets and cost
Turn/tool/wall-time/reported-token budgets are enforced. Cost is unknown (`null`) because no price catalog is configured. Unknown is not zero.

## Troubleshooting
- `doctor`: checks Node, sandbox binary, config presence. It does not verify live provider or full isolation by itself.
- Sandbox unavailable: install bubblewrap/util-linux and enable unprivileged user namespaces. There is no unsafe host fallback.
- Provider errors: HTTP bodies are withheld to protect privacy. Check model availability, endpoint HTTPS/443, and credential environment variable.
- Blocked run: inspect `status`, `events`, `artifacts`; resolve the cause or cancel. Do not delete state to force replay.

## Backup
Stop workers, then copy the state directory including SQLite WAL/SHM or use SQLite backup tooling. Artifacts are required for checkpoint integrity.

## Reproducing evidence
`pnpm verify` and `pnpm demo` assert the demo invariants but do not rewrite committed evidence. Run `pnpm demo:evidence` to regenerate `docs/evidence/phase1-demo.json`, `phase1-demo.diff` and `phase1-validation.json`; run/approval identifiers change on every execution, so commit the refreshed files together with the matching verify log.
