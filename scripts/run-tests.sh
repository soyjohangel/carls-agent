#!/usr/bin/env bash
set -euo pipefail
# The asset copy is part of the build contract: dist must be complete before the
# suite runs, and tests/unit/build-artifacts.test.ts asserts that it is.
tsc -b && node scripts/copy-assets.mjs && vitest run
