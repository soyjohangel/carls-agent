# ADR 0007 — Mode presets and resumable approvals (subphase 2.5)

Date: 2026-11-04. Status: accepted.

## Context

Phase 1 shipped two modes (`ASK`, `ACCEPT_EDITS`) as a lookup table with special cases in `evaluate()`. Phase 2 requires `PLAN`, `AUTO` and `YOLO`, an explicit precedence chain, approvals that survive a daemon restart, and hot mode changes that cannot silently widen a previously granted decision.

## Decision

### Modes are data
1. **`PRESETS` is a table, not code branches.** Each mode maps every declared tool to `allow | ask | deny`. Adding a mode means adding a row, not a new `if`.
2. **`PRESET_VERSION = 2`.** Every policy revision records the preset version, and the version participates in the policy id. A decision made under version 1 cannot be mistaken for a version 2 decision.
3. **PLAN is genuinely read-only.** `fs.patch` requires approval; `validation.run` is **denied**, because a shell command is not a read — it executes code. The system prompt tells the model to describe intended edits as proposals.
4. **AUTO** allows edits and the operator-configured validation command inside scope.
5. **YOLO** is broad autonomy *inside the sandbox, workspace and budget only*. It grants nothing external and nothing explicitly denied. Instructions and security configuration (`AGENTS.md`, `palette.json`, `package.json`, `.github`, `tsconfig*`) still escalate to `ask` in every autonomous mode.

### Precedence is one function
6. `decide()` implements, highest first:
   **managed restrictions → explicit denies → workspace scope → user authorizations → mode preset → conservative fallback.**
7. **External effects are denied implicitly in every mode**, including YOLO. A specific persisted authorization is required; no preset can grant publish/deploy/pay/message/credentials/exfiltration. `NEVER_IMPLICIT` enumerates them.
8. Hard-deny credential paths and out-of-scope resources are checked before the precedence function, so no mode can reach them.

### Approvals are resumable and bound
9. Approval states: `pending | allowed | denied | expired | superseded`, with `once | run | workspace` scope and a bounded TTL.
10. An approval is bound to the **normalized argument digest, resources and policy revision**. Changing the arguments produces a different digest, so a run-scoped grant does not cover a different edit. Verified with two genuinely different edits to the same file.
11. **Durability across restart.** A pending approval lives in SQLite; the daemon holds no authoritative in-memory copy. Verified with a real `SIGKILL` of the daemon: a second client resolves the surviving approval over HTTP, and a second resolution returns 409.

### Hot mode change
12. **Operator-only.** `changeMode` rejects `model`, `engine` and empty actors, and requires a non-empty reason. Over HTTP it additionally requires the local bearer token; without it the request is 401.
13. **A new policy revision every time.** The mode change creates revision *n+1* with a new digest.
14. **Pending approvals are superseded, not inherited.** Both widening *and* narrowing supersede every pending approval, with an `approval.superseded` event each and a count on `mode.changed`. Rationale: a decision must be made against the policy actually in force. Carrying a pending request across a revision change would let a widening change inherit an approval obtained under a narrower policy.
15. **Workspace content is never policy.** `AGENTS.md`/`README.md` claiming to be an operator command cannot change the mode, lift a deny, or grant an approval. Denies come from operator config only.

## Alternatives considered

- **Mode-specific `if` branches.** Rejected: the special cases were already accumulating, and a new mode would have needed edits in several places.
- **Treat PLAN's shell as a read.** Rejected: `validation.run` executes arbitrary operator-configured code and can have side effects.
- **Let YOLO imply external effects.** Rejected explicitly by the specification and by the threat model.
- **Keep pending approvals across a mode change.** Rejected: it silently widens authority. Superseding forces a fresh, informed decision.
- **Only supersede when widening.** Rejected: on narrowing, the operator would otherwise approve an action the new mode forbids, and the engine would then deny it anyway — a confusing, wasted approval.
- **Store approvals in daemon memory for speed.** Rejected: the acceptance requirement is survival of a daemon restart.

## Consequences

- Verified matrix: 5 modes × 5 tools, plus deny/scope/managed/authorization precedence, sensitive-config escalation, and external denial in all modes.
- Verified with a real daemon: mode change audited over authenticated HTTP, 401 without a token, hostile `AGENTS.md` ineffective, pending approval survives `SIGKILL` and is resolved by a different client, double resolution refused.
- The cost is more approvals after a mode change. That is deliberate.
- Still not implemented: organization-managed policy distribution (`managedRestrictions` is an input to `decide()` but no managed source is wired), external-effect adapters, and approval delegation between users.
