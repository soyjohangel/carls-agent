#!/usr/bin/env bash
# Local reproducibility gate. NOT equivalent to independent remote CI:
# it runs on the operator's machine, with the operator's kernel, network and
# preinstalled system packages. It proves the committed tree builds and passes
# from a clean checkout; it does not prove the result on a fresh hosted runner.
#
# Usage: bash scripts/verify-clean.sh [--keep] [--log-dir <dir>]
#   --keep             keep the temporary clone for inspection
#   --log-dir <dir>    write the log there instead of verification-output/
#
# Requires the pinned Node and pnpm on PATH (see .nvmrc and package.json).
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

# Heavy gate: never overlap a soak. Re-entrant via CARLS_GATE_LOCK_HELD so the
# nested gates this script runs do not deadlock against it.
if [[ "${CARLS_GATE_LOCK_HELD:-0}" != "1" ]]; then
  export CARLS_GATE_LOCK_HELD=1
  exec node "$repo_root/scripts/with-gate-lock.mjs" verify-clean -- bash "${BASH_SOURCE[0]}" "$@"
fi

keep=0
log_dir="$repo_root/verification-output"
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) keep=1; shift ;;
    --log-dir) log_dir="$2"; shift 2 ;;
    *) printf 'Unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then printf 'node not found on PATH\n' >&2; exit 2; fi
if ! command -v pnpm >/dev/null 2>&1; then printf 'pnpm not found on PATH\n' >&2; exit 2; fi
if ! command -v git >/dev/null 2>&1; then printf 'git not found on PATH\n' >&2; exit 2; fi

# The clone contains only committed state, so an unclean tree would be verified
# against different sources than the ones the operator is looking at.
if [ -n "$(git status --porcelain)" ]; then
  printf 'verify-clean clones HEAD, so the working tree must be clean. Commit or stash first.\n' >&2
  git status --short >&2
  exit 2
fi

commit="$(git rev-parse HEAD)"
short_commit="$(git rev-parse --short HEAD)"
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
start_seconds=$SECONDS
mkdir -p "$log_dir"
log_file="$log_dir/verify-clean-${short_commit}-$(date -u +%Y%m%dT%H%M%SZ).log"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/carls-verify-clean.XXXXXX")"

cleanup() {
  if [ "$keep" -eq 1 ]; then printf '\nClone kept at: %s\n' "$work_dir" | tee -a "$log_file";
  else rm -rf "$work_dir"; fi
}
trap cleanup EXIT

exec > >(tee -a "$log_file") 2>&1

printf '=== CARLS local reproducibility gate ===\n'
printf 'NOT independent remote CI. Same host, kernel and system packages as the operator.\n'
printf 'started_at_utc : %s\n' "$started_at"
printf 'source_repo    : %s\n' "$repo_root"
printf 'commit         : %s\n' "$commit"
printf 'clone_dir      : %s\n' "$work_dir"
printf 'host           : %s %s %s\n' "$(uname -s)" "$(uname -r)" "$(uname -m)"
if [ -r /etc/os-release ]; then printf 'os             : %s\n' "$( . /etc/os-release && printf '%s' "${PRETTY_NAME:-unknown}")"; fi
printf 'cpu            : %s\n' "$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed 's/^ *//' || printf 'unknown')"
printf 'cpu_count      : %s\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || printf 'unknown')"
printf 'memory         : %s\n' "$(awk '/MemTotal/{printf "%.1f GiB", $2/1048576}' /proc/meminfo 2>/dev/null || printf 'unknown')"
printf 'node           : %s (%s)\n' "$(node --version)" "$(command -v node)"
printf 'pnpm           : %s\n' "$(pnpm --version)"
printf 'git            : %s\n' "$(git --version)"
printf 'bubblewrap     : %s\n' "$(bwrap --version 2>/dev/null || printf 'MISSING')"
printf 'ripgrep        : %s\n' "$(rg --version 2>/dev/null | head -1 || printf 'MISSING')"
printf 'prlimit        : %s\n' "$(prlimit --version 2>/dev/null || printf 'MISSING')"
printf '\n'

step() {
  local name="$1"; shift
  local step_start=$SECONDS
  printf '\n--- STEP: %s ---\n' "$name"
  if "$@"; then
    printf -- '--- PASS: %s (%ss)\n' "$name" "$((SECONDS - step_start))"
  else
    local code=$?
    printf -- '--- FAIL: %s (exit %s, %ss)\n' "$name" "$code" "$((SECONDS - step_start))"
    exit "$code"
  fi
}

step "clone committed tree" git clone --quiet --no-hardlinks "$repo_root" "$work_dir/repo"
cd "$work_dir/repo"
step "checkout $short_commit" git checkout --quiet --detach "$commit"

printf '\n--- STEP: assert pristine checkout ---\n'
pristine_fail=0
if find . -path ./.git -prune -o -type d -name node_modules -print | grep -q .; then printf 'unexpected node_modules in clone\n'; pristine_fail=1; fi
if find . -path ./.git -prune -o -type d -name dist -print | grep -q .; then printf 'unexpected dist/ in clone\n'; pristine_fail=1; fi
if find . -path ./.git -prune -o -type f -name '*.tsbuildinfo' -print | grep -q .; then printf 'unexpected *.tsbuildinfo in clone\n'; pristine_fail=1; fi
if [ "$pristine_fail" -ne 0 ]; then printf -- '--- FAIL: pristine checkout\n'; exit 1; fi
printf -- '--- PASS: pristine checkout (no node_modules, dist/ or *.tsbuildinfo)\n'

step "runtime version check" pnpm runtime:check
step "install --frozen-lockfile" pnpm install --frozen-lockfile
step "lint" pnpm lint
step "typecheck" pnpm typecheck
step "test" pnpm test
step "build" pnpm build
step "smoke" pnpm smoke

printf '\n--- STEP: worktree must remain clean after verification ---\n'
if [ -n "$(git status --porcelain)" ]; then
  printf 'FAIL: verification modified the working tree:\n'
  git status --short
  exit 1
fi
printf -- '--- PASS: worktree clean after verification\n'

printf '\n=== RESULT: PASS ===\n'
printf 'commit        : %s\n' "$commit"
printf 'started_at_utc: %s\n' "$started_at"
printf 'finished_at_utc: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf 'duration_s    : %s\n' "$((SECONDS - start_seconds))"
printf 'log_file      : %s\n' "$log_file"
printf 'Reminder: this is a local gate on the operator host, not independent remote CI.\n'
