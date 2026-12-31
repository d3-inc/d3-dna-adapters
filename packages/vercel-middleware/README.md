# @d3-inc/d3-dna-vercel-middleware

The [DNA](https://ai.d3.com) middleware for Vercel, as Routing Middleware. On
every request it extracts the signature headers, user agent, and IP, asks the DNA policy endpoint for a decision, and passes or blocks
accordingly — failing open if the policy call errors or times out, so an
outage never takes down your site.

## Install

```sh
npm i @d3-inc/d3-dna-vercel-middleware
```

Versions up to 0.8.0 were published as `@d3-inc/d3-edge-vercel-middleware`. To switch, change the package
name in `package.json` and in your import; nothing else changes.

## Usage

```ts
// middleware.ts (project root)
import { createD3Middleware, config } from '@d3-inc/d3-dna-vercel-middleware';

export default createD3Middleware();
export { config };
```

Set one project environment variable, `DNA_API_KEY`, to your org's API key
(`d3_k_…`, from the API keys page of your DNA dashboard).

Without it ordinary requests pass through without enforcement or reporting. `DNA_ENABLED=false` does the same with the key in place. The
[docs](https://ai.d3.com/docs/sdks/vercel#configuration) list every setting and
map the earlier `POLICY_*` names, which are still read.

## DNA Pay MCP

The default matcher covers DNA Pay and OAuth discovery. If you use a custom
matcher, include `/.well-known/d3/*`, `/.well-known/poppy.json` and
`/.well-known/oauth-protected-resource` with all its subpaths, including
`/.well-known/oauth-protected-resource/.well-known/d3/mcp`.

On HTTPS sites using the default port, DNA can advertise
`https://<site>/.well-known/d3/mcp` for paid page access. The middleware
reserves this path even when disabled. It never forwards these calls to your
app. Your own MCP server can still use `withD3Mcp` on a separate route.

On the reserved path only, the middleware forwards a DNA Pay reader access
token from `Authorization` separately from the adapter key. Site cookies and
site credentials stay out of the [relay](../../PROTOCOL.md#same-site-mcp-relay).
To keep the token back, include `Authorization` or `X-D3-Reader-Authorization`
in `DNA_EXCLUDE_HEADERS` (`excludeHeaders`). Either exclusion makes the middleware
omit `supportsSiteMcpOAuth` from decision calls. Public tools remain available.

When DNA marks a reader sign-in or scope challenge, the middleware returns
`401` or `403` with `WWW-Authenticate` and an empty body. An adapter key
failure returns `503` without a challenge.

## Sampling

`DNA_SAMPLE_RATE` (`sampleRate`) sends only a share of requests for a
decision, as 1/n (`0.25` sends 1 in 4; `0.3` is read as 1 in 3). The rest
continue to the site, credentials stripped, tagged `x-d3-edge: unsampled`.
Signed requests, payments and the [DNA Pay MCP paths](#dna-pay-mcp) above
always bypass sampling. Each decision call states its rate in
`x-d3-sample-rate`, so DNA scales the dashboard counts back up
([protocol](../../PROTOCOL.md#sampling)). Once a minute per host one request takes
the call whatever the draw says, and so does the first after a start, so a
page DNA priced since is not skipped for long. If that call fails, the page is
served even where the site fails closed; a paying request still gets a `502`.

## Rules DNA sends ahead

From 0.15.0 the middleware keeps the [profile](../../PROTOCOL.md#the-profile)
DNA sends for each host. Its block rules answer `403` with no call, tagged
`x-d3-edge: local-block`, and its sample rules set the rate per path or
header. `DNA_LOCAL_RULES=false` (`localRules: false`) ignores the block rules.
A `DNA_SAMPLE_RATE` you set wins over every sample rule that would lower it, and a timeout you set
wins over the profile's budgets.

## A link DNA adds

From 0.16.0 DNA can add a `Link` header to what your site sends, such as one that points agents at
`/.well-known/poppy.json`. Yours stays beside it. Middleware never sees your site's answer, so the link goes on every
status and type, and your app sees it as a `link` header on the request. DNA can change no other header of the answer
([protocol](../../PROTOCOL.md#the-plan)).

## Request bodies DNA asks for

From 0.15.0 DNA can ask for a request's body, up to 1 MiB, only where a rule
of yours needs it. The middleware sends it with the decision call
([protocol](../../PROTOCOL.md#the-request-body)). `DNA_SEND_BODY=false`
(`sendBody: false`) keeps every body back.

## What reaches DNA, and the origin

On ordinary decisions request headers and cookie names reach DNA so rules can read them,
except `Authorization`, `Proxy-Authorization` and anything listed in
`DNA_EXCLUDE_HEADERS` or `DNA_EXCLUDE_COOKIES` (`excludeHeaders`,
`excludeCookies`). DNA reads them
for rules and doesn't store them. Our two cookies travel under their own
headers: `__Host-d3pay` (a DNA session) and `__Host-d3person` (a browser-check
pass). Keep each list to 128 names: past that the middleware logs a warning,
and a rule on a header or cookie a request lacks is skipped.

**Cookies and credentials stay with your site.** From 0.15.0 DNA gets only the
names of your site's cookies, and of headers that read like a credential, such as
`X-Api-Key` ([the full rule](../../PROTOCOL.md#what-stays-at-the-site)). When a rule
of yours checks one's value, DNA asks for that one by name. The first such
request takes a second call. To send a value
on every call instead, list its name in `DNA_SEND_HEADERS` or `DNA_SEND_COOKIES`
(`sendHeaders`, `sendCookies`). On an MCP route under `withD3Mcp` that list is the
only way: DNA can't ask there.

The site sees neither cookie, nor a payment header, nor a `d3pay_handoff`,
`d3pay_check` or `d3pay_browser` query parameter: the middleware strips them
before `next()` (rewriting when the URL changed), on a pass and on fail-open,
and appends `Set-Cookie` and `Payment-Receipt` to the response on the way back.
With DNA switched off the request continues as it arrived.

An MCP route takes `withD3Mcp(handler)` instead, outside the middleware's
matcher: it also lifts a payment out of the call's `_meta`, keeps it from the
handler, and adds the receipt to the result.

The policy call carries the visitor's country, read with `geolocation()` from
Vercel's own header, and from 0.7.0 the browser's client hints and
`accept-language`; they are logged on the request record and decide nothing.

## Docs

Full documentation, including config options and the decision model:
[ai.d3.com/docs](https://ai.d3.com/docs).

## License

Apache-2.0
