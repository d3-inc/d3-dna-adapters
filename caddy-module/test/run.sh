#!/usr/bin/env bash
# Vets and tests the module, builds Caddy with it, and checks the built binary answers through it.
# Caddy's builder image runs everything, pinned by digest: moving it is a deliberate edit here.
set -euo pipefail

IMAGE=${CADDY_BUILDER_IMAGE:-caddy:2.11.9-builder@sha256:409a9e515de42fb07fda78ac23b0c37f75d6a039858c399cad3de5c1c97eeeeb}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)

# DOCKER_ARGS adds mounts, such as a module cache, for a local run.
# shellcheck disable=SC2086
docker run --rm ${DOCKER_ARGS:-} -v "$ROOT:/src" -w /src/caddy-module "$IMAGE" sh -euc '
  test -z "$(gofmt -l .)" || { gofmt -l .; echo "gofmt: the files above are not formatted"; exit 1; }
  go vet ./...
  go test -count=1 ./...
  xcaddy build --with github.com/d3-inc/d3-dna-adapters/caddy-module=/src/caddy-module --output /tmp/caddy
  /tmp/caddy list-modules | grep -qx "http.handlers.dna"
  sh test/smoke.sh /tmp/caddy
'
