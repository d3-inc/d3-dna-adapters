# @d3-inc/d3-dna-cloudflare-adapter

The [DNA](https://ai.d3.com) middleware for Cloudflare Workers. In front of
your site, it extracts the signature headers, user agent, and IP from each
request, asks the DNA policy endpoint for a decision, enforces it, and forwards allowed traffic to your
origin — failing open if the policy call errors or times out, so an outage
never takes down your site.

## Install

```sh
npm i @d3-inc/d3-dna-cloudflare-adapter
```

Versions up to 0.9.0 were published as `@d3-inc/d3-edge-cloudflare-adapter`. To switch, change the package
name in `package.json` and in your import; nothing else changes.

## Usage — your site is already a Worker

Wrap your existing handler. One line, no second worker, no route changes:

```ts
// src/index.ts
import { withD3Edge } from '@d3-inc/d3-dna-cloudflare-adapter';

export default withD3Edge({
  async fetch(request, env, ctx) {
    // your existing worker, unchanged
  },
});
```

Blocked requests get a `403` before your `fetch` runs. Allowed traffic
reaches it as before. Non-fetch handlers (`scheduled`, `queue`, …) pass
through untouched. `ORIGIN`/`ORIGIN_URL` are not needed; the wrapped
handler is the origin.

## Usage — external origin

Origin not on Workers (nginx, a VPS, another cloud)? The
[Deploy to Cloudflare button](https://ai.d3.com/docs/sdks/cloudflare#the-deploy-button)
sets this shape up from the browser, no code. By hand, deploy the adapter
as a standalone worker on a zone route:

```ts
// src/index.ts
import worker from '@d3-inc/d3-dna-cloudflare-adapter';

export default worker;
```

```toml
# wrangler.toml
name = "my-site-d3-edge"
main = "src/index.ts"
compatibility_date = "2025-06-01"

# Zone route: your DNS record stays as-is; pass-traffic flows to your origin.
routes = [{ pattern = "www.example.com/*", zone_name = "example.com" }]
```

Origin a Worker you can't edit, or a Pages project? Attach the standalone
worker with `custom_domain = true` and an `ORIGIN` service binding instead —
a custom domain replaces the hostname's DNS record, so it always needs
`ORIGIN` (or `ORIGIN_URL`) to reach the origin. The
[docs](https://ai.d3.com/docs/sdks/cloudflare) cover every shape.

With either shape, set your org's API key (from the API keys page of your
DNA dashboard) as a secret. It is the only setting DNA needs:

```sh
npx wrangler secret put DNA_API_KEY
```

Without it the Worker passes site traffic through without enforcement or reporting.
`DNA_ENABLED = "false"` does the same with the key in place. The exported
`Env` type documents every variable, and the
[docs](https://ai.d3.com/docs/sdks/cloudflare#earlier-variable-names) map the
earlier `POLICY_*` names, which are still read.

## Usage — no Worker at all: a Snippet

On a paid Cloudflare plan you can paste a single-file
[Snippet](https://ai.d3.com/docs/sdks/cloudflare#paste-a-snippet) into your
zone instead of deploying a Worker — same enforcement, no npm install (the
file can't import this package; Snippets have no dependencies). The pasteable
file lives in
[d3-dna-adapters](https://github.com/d3-inc/d3-dna-adapters/tree/main/cloudflare-snippet),
tested there.

## Same-site MCP

Without a `POLICY_WORKER` service binding, both Worker forms reserve
`https://<your-host>/.well-known/d3/mcp` for DNA Pay. The Worker route must
cover that path. Your own MCP endpoints, including `/mcp`, keep their usual
handling.

A tool call can contain a private handoff, so the Worker never forwards
requests on the reserved path to your origin or wrapped handler. It returns
`404` when DNA is off or the endpoint lacks the relay, and `503` on a relay outage.

This requires [relay support](../../PROTOCOL.md#same-site-mcp-relay) on your
DNA policy endpoint. DNA decides when to advertise the URL. The Worker uses
the existing key and sends the MCP message directly to the policy endpoint's
relay, without site cookies, site credentials, sampling or reporting.
The Worker waits up to 30 seconds for the complete reply and buffers up to
4 MiB. A timeout or a larger reply returns `503`.

On this path only, the Worker forwards a DNA Pay reader access token from
`Authorization` separately from the adapter key. To keep the token back,
include `Authorization` or `X-D3-Reader-Authorization` in `DNA_EXCLUDE_HEADERS`.
Either exclusion makes the Worker omit `supportsSiteMcpOAuth` from decision
calls. Public tools remain available.

When DNA marks a reader sign-in or scope challenge, the Worker returns
`401` or `403` with `WWW-Authenticate` and an empty body. An adapter key
failure returns `503` without a challenge.

With `POLICY_WORKER`, the adapter leaves this path to the installation's
existing routing. Requests can reach the origin or wrapped handler.

## Sampling

`DNA_SAMPLE_RATE` sends only a share of requests for a decision, as 1/n
(`0.25` sends 1 in 4; `0.3` is read as 1 in 3). The rest go straight to the
origin, credentials stripped, tagged `x-d3-edge: unsampled`. Signed requests,
payments (including an MCP call's `_meta`), `/.well-known/d3/*` and
`/.well-known/poppy.json` always bypass sampling. The same applies to
`/.well-known/oauth-protected-resource` and all its subpaths.
Each decision call states
its rate in `x-d3-sample-rate`, so DNA scales the dashboard counts back up
([protocol](../../PROTOCOL.md#sampling)). Once a minute per host one request takes
the call whatever the draw says, and so does the first after a start, so a
page DNA priced since is not skipped for long. If that call fails, the page is
served even where the site fails closed; a paying request still gets a `502`.

## Rules DNA sends ahead

From 0.15.0 the adapter keeps the [profile](../../PROTOCOL.md#the-profile) DNA
sends for each host. Its block rules answer `403` with no call, tagged
`x-d3-edge: local-block`, and its sample rules set the rate per path or
header. `DNA_LOCAL_RULES=false` ignores the block rules. A `DNA_SAMPLE_RATE`
you set wins over every sample rule that would lower it, and a `DNA_TIMEOUT_MS` or
`DNA_PAYMENT_TIMEOUT_MS` you set wins over the profile's budgets.

## Request bodies and pages DNA asks for

From 0.15.0 DNA can ask for more than the headers, and only where a rule or a
feature of yours needs it:

- **A request's body**, up to 1 MiB, sent with the decision call
  ([protocol](../../PROTOCOL.md#the-request-body)). `DNA_SEND_BODY=false`
  keeps every body back.
- **Your site's answer**, up to 4 MiB, which DNA edits and sends back
  ([protocol](../../PROTOCOL.md#response-relay)). An answer that sets a
  cookie, says `private` or `no-store`, or follows an `Authorization` header
  stays with your site unless you set `DNA_RELAY_CARRY=true`.
  `DNA_RELAY=false` turns this off, with every other relay.

## What reaches DNA, and the origin

On ordinary decisions request headers and cookie names reach DNA so rules can read them,
except `Authorization`, `Proxy-Authorization` and anything listed in
`DNA_EXCLUDE_HEADERS` or `DNA_EXCLUDE_COOKIES`. DNA reads them
for rules and doesn't store them. Our two cookies
travel under their own headers: `__Host-d3pay` (a DNA session) and
`__Host-d3person` (a browser-check pass). Keep each list to 128 names: past
that the adapter logs a warning, and a rule on a header or cookie a request
lacks is skipped.

**Cookies and credentials stay with your site.** From 0.15.0 DNA gets only the
names of your site's cookies, and of headers that read like a credential, such as
`X-Api-Key` ([the full rule](../../PROTOCOL.md#what-stays-at-the-site)). When a rule
of yours checks one's value, DNA asks for that one by name. The first such
request takes a second call. To send a value
on every call instead, list its name in `DNA_SEND_HEADERS` or `DNA_SEND_COOKIES`.

The origin sees neither cookie, nor a payment header, nor a payment in an MCP
call's `_meta`, nor a `d3pay_handoff`, `d3pay_check` or `d3pay_browser` query
parameter: the adapter strips them before the fetch, on a pass and on
fail-open, and appends `Set-Cookie` and `Payment-Receipt` to the response on the
way back, plus the receipt under `_meta` in an MCP result.

Two paths hand the origin the request as it arrived: DNA switched off
(passthrough) and an ACME challenge.

The policy call carries what Cloudflare saw of the connection, from `request.cf`
on every plan: ASN and organisation, country, HTTP protocol, TLS version and
cipher, ClientHello length, extension and cipher hashes, TCP RTT. From 0.8.0 it
also carries the browser's client hints (`sec-ch-ua`, `sec-ch-ua-platform`,
`sec-ch-ua-mobile`) and `accept-language`. They are logged on the request
record for analysis and decide nothing.

## Docs

Full documentation, including origin binding options and the decision model:
[ai.d3.com/docs](https://ai.d3.com/docs).

## License

Apache-2.0
