#!/usr/bin/env bash
set -euo pipefail
tsc -b && vitest run
