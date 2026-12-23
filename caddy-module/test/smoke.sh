#!/bin/sh
# Runs a built Caddy on test/Caddyfile and checks what a visitor gets from each site in it.
set -eu

CADDY=$1
"$CADDY" run --config test/Caddyfile --adapter caddyfile >/tmp/caddy.log 2>&1 &
CADDY_PID=$!
finish() {
  status=$?
  kill "$CADDY_PID" 2>/dev/null || true
  [ "$status" -eq 0 ] || cat /tmp/caddy.log
}
trap finish EXIT

for _ in $(seq 50); do
  curl -s -o /dev/null http://127.0.0.1:9002/ && break
  sleep 0.1
done

failures=0
check() {
  name=$1 want=$2 got=$3
  case "$got" in
    *"$want"*) echo "ok - $name" ;;
    *) echo "not ok - $name: want [$want] in [$got]"; failures=$((failures + 1)) ;;
  esac
}

visit() {
  curl -s -D - "$@"
}

answer=$(visit -H 'Cookie: site=1; __Host-d3person=p' 'http://127.0.0.1:8080/a?keep=1&d3pay_browser=x')
check "a pass reaches the origin tagged" "X-D3-Edge: pass" "$answer"
check "the origin never sees our cookie or parameter" "origin cookie=[site=1] query=[keep=1]" "$answer"

answer=$(visit http://127.0.0.1:8081/a)
check "a block answers 403" "HTTP/1.1 403" "$answer"
check "a block names its rule" '"ruleId":"r1"' "$answer"

answer=$(visit http://127.0.0.1:8082/a)
check "an endpoint that fails falls open" "X-D3-Edge: fail-open" "$answer"

answer=$(visit -H 'Payment-Signature: sig' http://127.0.0.1:8082/a)
check "a paying request never falls open" "HTTP/1.1 502" "$answer"
check "a paying request is told why" '{"error":"payment_unavailable"}' "$answer"

answer=$(visit -H 'Cookie: site=1; __Host-d3pay=s' 'http://127.0.0.1:8083/a?keep=1&d3pay_handoff=x')
check "with DNA off, the tag says so" "X-D3-Edge: disabled" "$answer"
check "with DNA off, a later rewrite never sees our names" "cookie=[site=1] query=[keep=1]" "$answer"

for port in 8084 8085; do
  answer=$(visit "http://127.0.0.1:$port/paid")
  check "a paid visitor of a dead origin gets the 502 ($port)" "HTTP/1.1 502" "$answer"
  check "a paid visitor of a dead origin gets the receipt ($port)" "Payment-Response: r1" "$answer"
  check "a paid visitor of a dead origin gets the cookie ($port)" "Set-Cookie: __Host-d3pay=t" "$answer"
done
check "the site's own error page is served" "sorry" "$answer"

[ "$failures" -eq 0 ]
