# ADR 0002 — Reproducibility gate and version pinning (subphase 2.0)

Date: 2026-11-04. Status: accepted.

## Context

Phase 1 closed with two gaps that block honest acceptance: GitHub Actions is disabled at the account level (dispatch returns HTTP 422), and no live model credentials exist. Separately, a real defect was found during closure: `lint` and `test` ran before the TypeScript project references were emitted, so they only passed when an earlier build had left `dist/` behind. A fresh checkout failed with thousands of type-resolution errors.

The toolchain was also loosely pinned (`engines.node: ">=24.22.2 <25"`), which allows a future Node 24 patch release to change behaviour silently.

## Decision

1. **Pin exactly.** `engines.node` is `24.22.2`, `.nvmrc` is `24.22.2`, `packageManager` is `pnpm@12.16.1`. `.npmrc` keeps `engine-strict=true` and `save-exact=true`.
2. **Fail fast on mismatch.** `scripts/check-runtime.mjs` compares the running Node and pnpm against `package.json`, checks `.nvmrc` agreement, and exits non-zero with an actionable message. It is the first step of `pnpm verify`.
3. **Every gate builds its own references.** `lint`, `typecheck`, `test`, `smoke` and `demo` run `tsc -b` first. `verify` builds before anything else. This removes the ordering dependency that caused the defect.
4. **A clean-clone gate replaces remote CI provisionally.** `scripts/verify-clean.sh` refuses to run on a dirty tree, clones HEAD into a temporary directory, asserts the clone has no `node_modules`, `dist/` or `*.tsbuildinfo`, installs with `--frozen-lockfile`, runs every gate, and fails if the working tree became dirty. It records commit, timestamps, duration, tool versions and host facts.
5. **A regression test enforces gate isolation.** `tests/integration/fresh-checkout.test.ts` copies the tree, deletes build output before *each* of lint/typecheck/test, and requires each gate to pass and to emit the project references itself. Recursion is bounded by `CARLS_FRESH_CHECKOUT_CHILD`.
6. **Live acceptance is explicit and skippable.** `pnpm test:live` runs only `tests/live/**`. Without `CARLS_MODEL` and `CARLS_API_KEY` the live test is reported as skipped. The default `pnpm test` excludes that directory, so a normal run can never imply live verification.
7. **Credential hygiene is tested.** `tests/security/secrets.test.ts` scans the git-tracked tree for credential patterns and forbidden paths, asserts `.gitignore` coverage, and includes a positive control so a broken scanner cannot pass vacuously.

## Alternatives considered

- **Leave versions as ranges.** Rejected: a patch release could change SQLite, permission or stream behaviour between runs, and the failure would look like a product bug.
- **Rely on the GitHub workflow file as evidence.** Rejected: it has never executed. Claiming CI coverage from an unrun file would be a fabricated result.
- **Use a container for the clean gate.** Deferred, not rejected: Docker is not available in this environment and pulling an image adds a network dependency. The script is written so a container backend can be added later without changing its contract.
- **Make live tests part of `pnpm test` with silent skips.** Rejected: a skipped live test inside a green suite reads as coverage. A separate command makes the gap visible.

## Consequences

- Verification is slower: each gate compiles, and the fresh-checkout test performs a full copy, install and three gate runs. This is accepted in exchange for catching order-dependent build defects.
- `scripts/verify-clean.sh` is **not** independent CI. It shares the operator's kernel, system packages and network, so it cannot detect host-specific assumptions. This limitation is stated in the script header, the README and `docs/limitations.md`.
- Contributors must install the exact Node version. `nvm use` reads `.nvmrc`; the error message from `runtime:check` names the expected version.
- The fresh-checkout test creates a temporary git index so the secret-hygiene suite runs meaningfully inside the copy rather than silently finding no tracked files.
