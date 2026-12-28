#!/usr/bin/env bash
# Runs dna.caddy in real Caddy against a mock DNA endpoint and origin.
# Needs caddy, openssl and node on PATH. Usage: caddy/test/run.sh
set -u
cd "$(dirname "$0")"
export MOCK_PORT=${MOCK_PORT:-9000} ORIGIN_PORT=${ORIGIN_PORT:-3000}
export DNA_API_KEY=test-key DNA_ENDPOINT=https://127.0.0.1:$MOCK_PORT DNA_ENDPOINT_HOST=mock
certs=$(mktemp -d)
export SSL_CERT_FILE="$certs/cert.pem" TEST_KEY="$certs/key.pem"
export NODE_EXTRA_CA_CERTS="$SSL_CERT_FILE"
# Short budgets keep the timeout checks quick; production defaults are 5s and 15s.
export DNA_TIMEOUT=500ms DNA_PAYMENT_TIMEOUT=3s
export DNA_EXCLUDE_HEADERS=x-internal-token DNA_EXCLUDE_COOKIES=sid
pids=()
stop() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done
  wait 2>/dev/null
  rm -- "$SSL_CERT_FILE" "$TEST_KEY"
  rmdir "$certs"
}
trap stop EXIT
up() { for _ in $(seq 1 40); do curl --cacert "$SSL_CERT_FILE" -s -o /dev/null "$1" && return 0; sleep 0.25; done; echo "never came up: $1" >&2; exit 1; }

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1,DNS:news.example \
  -keyout "$TEST_KEY" -out "$SSL_CERT_FILE" 2>/dev/null || exit 1
node ../../test/origin.mjs & pids+=($!)
node mock-worker.mjs & worker=$!; pids+=($worker)
up "127.0.0.1:$ORIGIN_PORT"; up "$DNA_ENDPOINT/__log"
caddy run --config site.Caddyfile --adapter caddyfile >caddy.log 2>&1 & caddy=$!; pids+=($caddy)
up 127.0.0.1:8080; up 127.0.0.1:8085

node run.mjs live; live=$?
kill "$caddy"; wait "$caddy" 2>/dev/null
# Spelled as a site might: the switch reads it trimmed, in any case.
DNA_RELAY=' False' DNA_EXCLUDE_HEADERS='x-internal-token, Mcp-Name, Mcp-Method' \
  caddy run --config site.Caddyfile --adapter caddyfile >>caddy.log 2>&1 & caddy=$!; pids+=($caddy)
up 127.0.0.1:8080
node run.mjs relay-off; off=$?
kill "$worker"; wait "$worker" 2>/dev/null
node run.mjs dead; dead=$?
kill "$caddy"; wait "$caddy" 2>/dev/null
# DNA over plain HTTP: the decision works, the relay never leaves.
plain=http://127.0.0.1:$((MOCK_PORT + 1))
TEST_KEY= MOCK_PORT=$((MOCK_PORT + 1)) node mock-worker.mjs & pids+=($!)
up "$plain/__log"
DNA_ENDPOINT=$plain caddy run --config site.Caddyfile --adapter caddyfile >>caddy.log 2>&1 & pids+=($!)
up 127.0.0.1:8080
DNA_ENDPOINT=$plain node run.mjs relay-insecure; insecure=$?
exit $(( live || off || dead || insecure ))
