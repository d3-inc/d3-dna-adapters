#!/usr/bin/env bash
# CI on a pull request, in its merge commit: prints false when the pull request changes
# nothing the WordPress jobs read, else true. What it cannot work out is true.
# Usage: scripts/wordpress-affected.sh   (needs the merge commit's parents: fetch-depth 2)
set -u
cd "$(dirname "$0")/.."

# wordpress-affected.spec.ts fails when a WordPress test reads a file outside this list.
reads=(
  wordpress
  openresty/test/mock-decision.mjs
  openresty/test/parity.json
  test/site-mcp.mjs
  packages/protocol/src/vectors
  scripts/wordpress-affected.sh
  .github/workflows/test.yml
  .gitattributes # git archive obeys it when release.sh packs the zip
)

# Only a merge commit's first parent is the base; any other commit's is just the commit before it.
if git rev-parse --verify --quiet 'HEAD^2^{commit}' >/dev/null && git diff --quiet HEAD^1 HEAD -- "${reads[@]}"; then
  echo false
else
  echo true
fi
