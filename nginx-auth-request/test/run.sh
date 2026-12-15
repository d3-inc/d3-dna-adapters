#!/usr/bin/env bash
# Runs d3-edge.conf in stock nginx (Docker), as shipped and with its ramp-up on,
# against the mock DNA endpoint and the shared echo origin. Needs docker and node on PATH.
# Usage: nginx-auth-request/test/run.sh
set -u
cd "$(dirname "$0")"
IMAGE=${NGINX_IMAGE:-nginx:1.28.0-alpine@sha256:09ab424a8c788f8d0fe3a64429f6d19dfa526885c8609b748d0943a75dcb9f8c}
NAME=dna-nginx-test
work=$(mktemp -d)
pids=()
stop() {
  docker rm -f "$NAME" "$NAME-ramp-up" >/dev/null 2>&1
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done
  wait 2>/dev/null
  rm -rf "$work"
}
trap stop EXIT
up() { for _ in $(seq 1 60); do curl -s -o /dev/null "$1" && return 0; sleep 0.25; done; echo "never came up: $1" >&2; exit 1; }

if [ "$(uname)" = Linux ]; then
  host=127.0.0.1 net=(--network host) net_ramp_up=(--network host)
else
  host=$(docker run --rm "$IMAGE" getent ahostsv4 host.docker.internal | awk 'NR==1{print $1}')
  net=(-p 8130:8130) net_ramp_up=(-p 8131:8131)
fi
node render-conf.mjs "$host" "$work/nginx.conf" || exit 1
node render-conf.mjs "$host" "$work/ramp-up.conf" ramp-up || exit 1

ORIGIN_PORT=3020 node ../../test/origin.mjs & pids+=($!)
MOCK_PORT=9020 node ../../caddy/test/mock-worker.mjs & mock=$!; pids+=($mock)
up 127.0.0.1:3020; up 127.0.0.1:9020/__log

docker rm -f "$NAME" "$NAME-ramp-up" >/dev/null 2>&1
docker run -d --name "$NAME" "${net[@]}" -v "$work/nginx.conf":/etc/nginx/nginx.conf:ro "$IMAGE" >/dev/null || exit 1
docker run -d --name "$NAME-ramp-up" "${net_ramp_up[@]}" -v "$work/ramp-up.conf":/etc/nginx/nginx.conf:ro "$IMAGE" >/dev/null || exit 1
up 127.0.0.1:8130; up 127.0.0.1:8131

node run.mjs live; live=$?
kill "$mock"; wait "$mock" 2>/dev/null
node run.mjs dead; dead=$?

failed=$(( live || dead ))
[ "$failed" -eq 0 ] || {
  echo "--- nginx"; docker logs "$NAME" 2>&1 | tail -40
  echo "--- nginx, ramp-up"; docker logs "$NAME-ramp-up" 2>&1 | tail -40
}
exit "$failed"
