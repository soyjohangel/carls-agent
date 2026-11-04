# Evidence — subphase 2.0 (formal Phase 1 closure)

- **Date (UTC):** 2026-11-04
- **Commit:** `d0eafc118e85663256c822ec3f3846ff976ee334`
- **Branch:** `phase-2/2.0-closure`
- **Command:** `bash scripts/verify-clean.sh --log-dir docs/evidence`
- **Raw log:** `docs/evidence/verify-clean-d0eafc1-20261104T142449Z.log`

## Environment

| Fact | Value |
|---|---|
| OS | Debian GNU/Linux 13 (trixie) |
| Kernel / arch | Linux 6.1.189+ x86_64 |
| CPU | Intel(R) Xeon(R) @ 2.60GHz |
| RAM | 1.9 GiB |
| Node | v24.22.2 |
| pnpm | 12.16.1 |
| git | 2.47.3 |
| bubblewrap | 0.12.0 |
| ripgrep | 14.1.1 |
| prlimit | util-linux 2.41.5 |

These results apply to this environment only.

## Result: PASS

The gate cloned HEAD into a temporary directory, asserted the clone contained no `node_modules`, `dist/` or `*.tsbuildinfo`, installed from the lockfile, and ran every gate.

| Step | Result | Duration |
|---|---|---|
| clone committed tree | PASS | 0s |
| checkout `d0eafc1` | PASS | 0s |
| pristine checkout assertion | PASS | — |
| runtime version check | PASS | 0s |
| `pnpm install --frozen-lockfile` | PASS | 0s |
| `pnpm lint` | PASS | 8s |
| `pnpm typecheck` | PASS | 2s |
| `pnpm test` | PASS — 11 files, **43 tests** | 29s |
| `pnpm build` | PASS | 0s |
| `pnpm smoke` | PASS | 2s |
| worktree clean after verification | PASS | — |

Total duration: **41 seconds**.

## Additional checks executed

### Toolchain pinning, negative control
`pnpm runtime:check` under the pinned toolchain prints `Runtime OK: node 24.22.2, pnpm 12.16.1`.
Running the same script under the host Node 20.20.2 exits non-zero:

```
Runtime version check failed:
- Node 20.20.2 is running; this repository pins Node 24.22.2.
- Could not detect pnpm from npm_config_user_agent. Run verification through pnpm 12.16.1, not npm or bare node.
```

### Build-order regression
`tests/integration/fresh-checkout.test.ts` copies the tree, deletes `dist/` and `*.tsbuildinfo` before **each** of `lint`, `typecheck` and `test`, and requires each gate to pass and to emit `packages/contracts/dist/index.d.ts` itself. Passed inside the clean-clone run. This is the regression for the defect found during Phase 1 closure, where gates only passed because an earlier build had left output behind.

### Credential hygiene
`tests/security/secrets.test.ts` — 4 tests passed:
- no tracked credential files (`.env`, `hosts.yml`, `.netrc`, `.git-credentials`, key material);
- `.gitignore` coverage asserted via `git check-ignore`, with `.env.example` required to stay tracked;
- credential-pattern scan over every tracked text file (GitHub OAuth/PAT/fine-grained, OpenAI-style key, AWS key id, Slack token, private-key blocks, literal bearer credentials);
- positive control proving the scanner matches a planted credential, so it cannot pass vacuously.

The local `gh` credential file lives outside the repository at `/home/user/.config/gh/hosts.yml` and was set to mode `600`. It is not tracked.

### Live provider acceptance is visibly skipped
```
$ pnpm test:live
LIVE PROVIDER: NOT CONFIGURED. Live acceptance SKIPPED, not verified. Set CARLS_MODEL and CARLS_API_KEY to run it.
 Test Files  1 passed (1)
      Tests  1 passed | 1 skipped (2)
```
The end-to-end live test is **skipped**, not passed. The passing test only reports configuration status. No live-provider verification is claimed.

## Acceptance for 2.0

| Requirement | Status | Evidence |
|---|---|---|
| `docs/phase1-acceptance.md` with criterion/status/evidence/reproduce | Met | 22-row table |
| Exact pinning: `engines.node`, `.nvmrc`, `packageManager` | Met | all `24.22.2` / `pnpm@12.16.1` |
| `--frozen-lockfile` in verification | Met | gate step above |
| Version check first in `pnpm verify`, clear failure | Met | positive and negative control above |
| `scripts/verify-clean.sh` on a pristine clone | Met | this log |
| Gate fails if the tree ends dirty | Met | implemented; assertion passed |
| Log with date, commit, versions, duration | Met | raw log |
| Documented as not equivalent to independent CI | Met | script header, README, ADR 0002, `docs/limitations.md` |
| Regression test deleting `dist/` and `*.tsbuildinfo` | Met | fresh-checkout test |
| Credentials not versioned; gitignore covers them; scan test | Met | secrets suite |
| `docs/limitations.md` records live gap and `pnpm test:live` | Met | file present; skipped run above |

## Explicitly not verified
- Independent remote CI (account-level GitHub Actions restriction, HTTP 422).
- Live integration with a model provider (no credentials).
- macOS and Windows.
- Any duration beyond the seconds measured here.
