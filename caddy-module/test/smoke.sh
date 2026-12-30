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

# Caddy opens its listeners one by one, in no fixed order.
for port in $(sed -n 's/^:\([0-9]*\) {$/\1/p' test/Caddyfile); do
  for _ in $(seq 50); do
    nc -z 127.0.0.1 "$port" && break
    sleep 0.1
  done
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
check "the origin never sees our cookie or parameter" "origin cookie=[site=1] key=[] query=[keep=1]" "$answer"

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

credentials() {
  visit -H 'Cookie: tier=cookie-value' -H 'X-Api-Key: key-value' "$@"
}

answer=$(credentials http://127.0.0.1:8086/a)
check "a cookie and an API key never reach DNA by default" "X-D3-Edge: pass" "$answer"
check "the origin gets both unchanged" "origin cookie=[tier=cookie-value] key=[key-value]" "$answer"

answer=$(credentials http://127.0.0.1:8087/a)
check "the call that brings a profile holds the values" "X-D3-Edge: pass" "$answer"
answer=$(credentials http://127.0.0.1:8087/a)
check "a held profile that names the values gets them" '"ruleId":"values-sent"' "$answer"

answer=$(credentials http://127.0.0.1:8088/a)
check "an again that names the values gets them" '"ruleId":"values-sent"' "$answer"

answer=$(visit -H 'Accept-Encoding: gzip' -H 'X-Api-Key: visitor' http://127.0.0.1:8089/page)
check "a plan's header step reaches the visitor" 'Link: </a>; rel="alternate"' "$answer"
check "a plan's tag goes into a proxied page" '</title><script src="http://127.0.0.1:8089/.well-known/d3/tag.js"></script></head>' "$answer"
check "a plan's request step reaches the origin" "key=[from-plan]" "$answer"

[ "$failures" -eq 0 ]
