#!/usr/bin/env bash
# Local CI gate run before merge; mirrors .github/workflows/deploy.yml build-and-test (typecheck → test → build) plus workers tests.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -d node_modules ] || npm ci
npm run typecheck
npx vitest run
npm run build
npm run test:workers
