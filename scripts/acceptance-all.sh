#!/usr/bin/env bash
set -euo pipefail
pnpm acceptance:daemon && pnpm acceptance:processes && pnpm acceptance:effects && pnpm acceptance:modes && pnpm acceptance:budgets
