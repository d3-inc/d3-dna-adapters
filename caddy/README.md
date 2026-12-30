# DNA for Caddy

[DNA](https://ai.d3.com) enforcement in stock Caddy config: no plugin, no
custom build. Caddy asks DNA about each request, then serves the page, a block,
or DNA's answer to a **Charge** or **Require a human** rule: a `402`, a redirect
to DNA, or DNA's payment instructions in place of your page.

This is the forward-auth dialect of [the decision
protocol](../PROTOCOL.md#the-forward-auth-dialect): the original method and URL
ride in `X-Forwarded-*` headers, and the visitor's own headers, Web Bot Auth
signatures included, are copied along.

## Requirements

Caddy 2.11.7 or later (tested on 2.11.7 and 2.11.8). Earlier releases cannot
run this file: before 2.11.6 Caddy will not start with it, and before 2.11.7
it reads every request as paying.

## Install

1. Put [`dna.caddy`](./dna.caddy) beside your Caddyfile.
2. Add `import dna.caddy` once, at the top level and below your global options
   block if you have one, and `invoke dna` in each site you want covered.
   [`Caddyfile`](./Caddyfile) shows where. `invoke` runs before your `handle`
   blocks wherever the line sits, and DNA judges the URL the visitor sent, not
   what a `rewrite` or `try_files` made of it.
3. Create an API key at [dashboard.d3.com/keys](https://dashboard.d3.com/keys)
   and set it as `DNA_API_KEY` in Caddy's environment.
4. Restart Caddy. A reload doesn't give a running Caddy a new environment
   variable.

Ports 8113 and 8114 on `127.0.0.1` are the recipe's own. If something else uses
them, replace every `8113` and `8114` in `dna.caddy`.

Coming from the earlier `forward_auth` block? Remove it and its `http://:8113`
site first. Left beside `dna.caddy`, the duplicate site stops Caddy loading, and
a `forward_auth` left in a site asks DNA twice per request. Then rename
`D3_EDGE_ADAPTER_KEY` in Caddy's environment to `DNA_API_KEY`: left under the
old name, the key never reaches DNA and nothing is enforced.

## Revisions

`dna.caddy` sends its revision in `x-d3-adapter-set`, and its own version in
`dna-adapter`, and DNA answers only with what that build can
show. To upgrade, replace `dna.caddy` and reload; your Caddyfile does not change.

| Revision                                | Carries                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| none (the earlier `forward_auth` block) | Let in and Block, on a fixed list of headers. **Charge** and **Require a human** pages are served as ordinary pages            |
| 2                                       | Every header and cookie but your exclusions, and every rule: Let in, Block, Charge, Require a human, Charge or require a human |

An **MCP server** rule answers here as an **API** rule does. Charging per tool
call is revision 3, which rewrites request and response bodies, and stock Caddy
cannot.

## DNA Pay MCP

Starting with `caddy:1.4.0`, the recipe reserves `/.well-known/d3/mcp` before
sampling or forwarding to your site. On HTTPS port 443, DNA can advertise
that URL for paid page access. Use an HTTPS policy endpoint and leave
`Content-Type`, `Mcp-Session-Id` and `Mcp-Protocol-Version` available.
For stateless calls, use `caddy:1.5.1` or later and allow `Mcp-Method` and `Mcp-Name`.
Keep `invoke dna` on the site, including `/.well-known/d3/*` and
`/.well-known/poppy.json`. Sampled pages keep hosted discovery. The recipe
always checks DNA's own paths so links from fully checked pages work.

Caddy relays calls to DNA Pay through the local payment gateway. It returns
an error if the relay fails. The recipe still cannot charge for individual
tools on your own MCP server.

## Relay

Starting with `caddy:1.5.0`, DNA's answer can send a request to a DNA service,
such as a Markdown version of the page, in place of your origin. Caddy streams
the visitor's method, headers and body to `/v1/relay` and serves the answer
only when DNA marks it served, with `x-d3-edge: relay`.

| The relay                   | The visitor gets                                                 |
| --------------------------- | ---------------------------------------------------------------- |
| Answers                     | DNA's answer, with the receipt and cookies a pass would add      |
| Fails, on a `GET` or `HEAD` | Your page with `x-d3-edge: fail-open`, when DNA's rule allows it |
| Fails, any other way        | `502` with `{"error":"relay_unavailable"}`, never your page      |

The budget is 30 s. Caddy relays only over HTTPS: with an `http://`
`DNA_ENDPOINT`, every relay fails. Set `DNA_RELAY=false` in Caddy's environment
to turn relay off: Caddy then serves your page, or the same `502` when DNA's
rule does not allow it.

## Response headers

From `caddy:1.6.0` DNA can change your site's response headers: add a value
beside yours, replace one, or remove one, up to two of each per answer
([protocol](../PROTOCOL.md#response-headers-by-slot)). A change can be limited to
`200` pages of `text/html`. It never touches a security header, `Set-Cookie`, `Location`, `Content-Type` or
`Access-Control-*`; `dna.caddy` holds the full list. An answer DNA gives itself, a relayed one included, is not
changed.

## Request headers

From `caddy:1.7.0` DNA can set or remove up to two headers each of the request your site gets, for example to name
the agent that is asking ([protocol](../PROTOCOL.md#request-headers-by-slot)). It never touches your login, a cookie,
or a header that says who the visitor is or where the request came from. A header DNA sets replaces a visitor's own
copy. DNA can't remove a single cookie or URL parameter here.

## What each answer looks like

| DNA answers                                          | The visitor gets                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Let in                                               | Your page                                                                             |
| Block                                                | `403` with a JSON body                                                                |
| Block, to a browser DNA cannot yet tell from a bot   | `403` with DNA's check page; your page once the browser passes                        |
| A price or a human check                             | A `302` to DNA, or a `402` saying how to pay or sign in                               |
| A price, to a browser DNA cannot yet tell from a bot | `402` with DNA's check page                                                           |
| Payment instructions, to some agents                 | DNA's instructions as a `200` tagged `x-d3-edge: payment-stub`, in place of your page |
| Paid                                                 | Your page, with the receipt and DNA's session cookie added                            |
| Payment could not be taken                           | `502`, never your page                                                                |

A paid page gets `Cache-Control: private`, with your freshness directives kept,
so no shared cache serves it to another visitor.

## How fail-open works

A subrequest that errors reaches the visitor as an error. The recipe puts a
local gateway in front of the decision endpoint so DNA being down never takes
your site down:

| Request            | Budget (variable)            | If DNA is down, slow, or failing                |
| ------------------ | ---------------------------- | ----------------------------------------------- |
| No payment         | 5 s (`DNA_TIMEOUT`)          | `200`, your page served, `x-d3-edge: fail-open` |
| Presents a payment | 15 s (`DNA_PAYMENT_TIMEOUT`) | `502 payment_unavailable`, never a free page    |

Both budgets take a Caddy duration, such as `750ms`.

"Failing" covers three things: no connection, a `5xx` or `429` with no
`x-d3-edge` (from a proxy in between, never a decision), and DNA's own
`fail-open` answer. Every decision DNA makes carries `x-d3-edge`. Any other
status without it, such as a `431` for headers too large to forward, reaches
the visitor as it came.

A request presents a payment when it carries `Payment-Signature`, `X-Payment`
or `Payment-Authorization`, the `__Host-d3pay` cookie, or `?d3pay_handoff=` on
the URL. Settlement happens inside the 15 s.

A missing, unknown, expired or revoked key also answers `200 fail-open`, with
`x-d3-reason` set to `unknown-key`, `expired` or `revoked`. Alert on it: nothing
is enforced, and a visitor holding a DNA session gets a `502` on every page
until the key works. To check a key:

```sh
curl -sI https://edge-api.d3.com/v1/forward-auth \
  -H "x-d3-adapter-key: $DNA_API_KEY" | grep -i '^x-d3-reason'
```

A good key prints `malformed-tuple`: this check sends no request to judge.

## What leaves your infrastructure

To DNA:

- The visitor's headers, minus `Authorization` and `Proxy-Authorization`.
  Common credentials such as `X-Api-Key` and `X-Auth-Token` go with their value
  blanked. Caddy can only blank a name it is given: the list is in `dna.caddy`,
  and any other secret header still travels until you add it there.
- The names of your site's cookies, never their values. A rule can check that
  a cookie or one of those headers exists, but not what it holds. Our own cookies travel whole;
  `__Host-d3pay` and `__Host-d3person` as `d3pay-session` and `d3pay-person`.
- Names in `DNA_EXCLUDE_HEADERS` and `DNA_EXCLUDE_COOKIES` (comma-separated, in
  Caddy's environment) still travel; DNA drops them on arrival and reads them as
  withheld. To keep a header on your server, add `header_up -Name` to two
  blocks in `dna.caddy`, and again after each upgrade:
  `reverse_proxy {vars.d3_gateway}`, which asks DNA, and the `reverse_proxy` in
  `(dna_relay)`, which sends it a relayed request.
- Host, method and URL come from the request Caddy received, and the key and
  revision from `dna.caddy`. Behind a load balancer, set `trusted_proxies` and
  turn on `trusted_proxies_strict`, or a visitor can choose the IP DNA sees.
- Behind Cloudflare's proxy there is nothing to set: `CF-Connecting-IP` and
  `CF-Worker` also travel as fields of `x-d3-real-ip`, and
  DNA verifies on the visitor's address when the request came from Cloudflare's
  edge and not from a Worker ([protocol](../PROTOCOL.md#behind-cloudflare)).
  Don't list Cloudflare in `trusted_proxies`: DNA would then see the visitor's
  address without the Worker check. Never remove `CF-Worker` or
  `CF-Connecting-IP` before `invoke dna`, with `request_header -CF-Worker` or
  otherwise: without `CF-Worker`, DNA reads a Worker's request as Cloudflare's
  own.
- No request body, so a signed `POST` or `PUT` gets a capped verdict
  (`claimed`, reason `body-unattested`); `GET` and `HEAD` are unaffected.

To DNA's relay, only for a request DNA relays: the visitor's method, body and
headers, minus `Authorization`, `Proxy-Authorization`, `Cookie`, the platform
credentials DNA is never sent (`Mcp-Param-Dna-Key`, `X-Vercel-Oidc-Token`,
`Cf-Access-Jwt-Assertion`, `Cf-Access-Client-Id`, `Cf-Access-Client-Secret`)
and any `x-d3-*` or `d3pay-*` header. Our two cookies travel as
their headers, and payment headers as on the check. The names in
`DNA_EXCLUDE_HEADERS` still travel, and DNA drops them on arrival.

Caddy removes DNA's payment headers and cookies before forwarding the request
to your origin. It adds the receipt and DNA's `Set-Cookie` to the response.

If the URL contains `d3pay_handoff`, `d3pay_check`, `d3pay_browser` or
`d3pay_answer`, Caddy removes those parameters and re-encodes the remaining
query sorted by name. Otherwise it leaves the query unchanged.

## Coverage

On a site with **Charge** or **Require a human** rules, put `invoke dna` in the
site with no matcher. A request it skips never reaches DNA, so a priced page is
served free. Sampling, or matching only signed agents, skips requests. A request
with no `Host` names no site to check, so the recipe answers it `400`.

Use `invoke dna` in sites named by host. On a catch-all site (`:80`, `:443`) the
visitor picks the `Host` DNA checks, so a page served whatever the `Host` is
judged by the rules of any host they name, or by none.

Set such a site's caching on the origin, not with Caddy's `header` directive.
DNA's answers carry `Cache-Control: no-store` and a paid page gets the origin's
value narrowed; a `header` directive in the site can rewrite either.

## Sampling

You can send DNA only a share of your requests, for example to cut volume
during a scanner flood. The requests left out reach your site without a check.

```caddyfile
example.com {
	# Ask DNA about 1 request in 10.
	vars d3_sample_rate 0.1
	invoke dna
	reverse_proxy localhost:3000
}
```

**Where the line goes.** Put `vars d3_sample_rate` directly in the site block,
once. Inside a `handle` or `route` block it runs after `invoke`, too late, so
every request is checked. If two `vars` lines match one request, Caddy versions
differ on which one wins.

**Rates.** Use one of these values exactly. Any other value, such as `0.3` or
`10%`, is ignored, and every request is checked.

| Rate    | DNA is asked about |
| ------- | ------------------ |
| `0.5`   | 1 request in 2     |
| `0.25`  | 1 in 4             |
| `0.2`   | 1 in 5             |
| `0.1`   | 1 in 10            |
| `0.05`  | 1 in 20            |
| `0.02`  | 1 in 50            |
| `0.01`  | 1 in 100           |
| `0.005` | 1 in 200           |
| `0.002` | 1 in 500           |
| `0.001` | 1 in 1,000         |

Each call tells DNA the rate, so the dashboard scales its counts back up to
the full traffic ([protocol](../PROTOCOL.md#sampling)).

**These requests always bypass sampling**

- DNA's own paths under `/.well-known/d3/` and the discovery document at
  `/.well-known/poppy.json`
- Payments carrying a `Payment-Signature`, `X-Payment` or `Payment-Authorization`
  header, the `__Host-d3pay` cookie, or `?d3pay_handoff=` on the URL
- Signed requests with a `Signature` or `Signature-Input` header
- Browsers returning from DNA's check with `?d3pay_check=` or `?d3pay_browser=`
  on the URL

**What a skipped request means.**

- No rule applies to it: **Block** lets it in, a **Charge** page is served
  free, and a **Require a human** page is served without the check
  ([Coverage](#coverage)).
- DNA's cookies and URL parameters are still removed before your origin sees it.
- Its response has no `x-d3-edge` header. While testing, a response without one
  was skipped: send the request again.

**Keep priced pages fully checked.** Sample only the paths your **Charge** and
**Require a human** rules don't cover:

```caddyfile
example.com {
	# Every path except /premium and the paths under it.
	@unpriced not path /premium /premium/*
	# Ask DNA about 1 in 10 of those. /premium is always checked.
	vars @unpriced d3_sample_rate 0.1
	invoke dna
	reverse_proxy localhost:3000
}
```

## Testing it

[`test/run.sh`](./test/run.sh) needs `caddy`, `node`, `curl` and `openssl` on
`PATH`. It runs `dna.caddy` in real Caddy against a mock decision endpoint
and origin. It checks the MCP relay, relay by decision, what reaches DNA and the origin,
`handle` blocks and `try_files`, failure responses, timeouts and sampling.
The nginx recipe's suite reuses the mock decision endpoint.
