#!/usr/bin/env bash
# Runs d3-edge.conf in stock nginx (Docker) against the mock DNA endpoint and
# the shared echo origin. Needs docker, node and openssl on PATH.
# Usage: nginx-auth-request/test/run.sh
set -u
cd "$(dirname "$0")"
IMAGE=${NGINX_IMAGE:-nginx:1.28.0-alpine@sha256:09ab424a8c788f8d0fe3a64429f6d19dfa526885c8609b748d0943a75dcb9f8c}
NAME=dna-nginx-test
work=$(mktemp -d)
pids=()
stop() {
  docker rm -f "$NAME" >/dev/null 2>&1
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done
  wait 2>/dev/null
  rm -rf "$work"
}
trap stop EXIT
up() { for _ in $(seq 1 60); do curl -s -o /dev/null "$1" && return 0; sleep 0.25; done; echo "never came up: $1" >&2; exit 1; }

if [ "$(uname)" = Linux ]; then
  host=127.0.0.1 net=(--network host)
else
  host=$(docker run --rm "$IMAGE" getent ahostsv4 host.docker.internal | awk 'NR==1{print $1}')
  net=(-p 8130:8130)
fi
node render-conf.mjs "$host" "$work/nginx.conf" || exit 1
(cd "$work" && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -config - -keyout key.pem -out cert.pem 2>/dev/null) <<'EOF' || { echo "openssl could not make the test certificate" >&2; exit 1; }
[req]
prompt = no
distinguished_name = name
x509_extensions = san
[name]
CN = edge-api.d3.com
[san]
subjectAltName = DNS:edge-api.d3.com
EOF

ORIGIN_PORT=3020 node ../../test/origin.mjs & pids+=($!)
MOCK_PORT=9020 node ../../caddy/test/mock-worker.mjs & mock=$!; pids+=($mock)
DNA_NAME=edge-api.d3.com TLS_PORT=9021 MOCK_PORT=9020 TLS_CERT="$work/cert.pem" TLS_KEY="$work/key.pem" \
  node tls-front.mjs & pids+=($!)
up 127.0.0.1:3020; up 127.0.0.1:9020/__log

docker rm -f "$NAME" >/dev/null 2>&1
docker run -d --name "$NAME" "${net[@]}" -v "$work/nginx.conf":/etc/nginx/nginx.conf:ro \
  -v "$work/cert.pem":/etc/nginx/dna-test-ca.pem:ro "$IMAGE" >/dev/null || exit 1
up 127.0.0.1:8130

node run.mjs live; live=$?
kill "$mock"; wait "$mock" 2>/dev/null
node run.mjs dead; dead=$?

failed=$(( live || dead ))
[ "$failed" -eq 0 ] || { echo "--- nginx"; docker logs "$NAME" 2>&1 | tail -40; }
exit "$failed"
