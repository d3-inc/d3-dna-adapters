# The decision protocol

Every adapter in this repo — and every one you write yourself — speaks the
same contract to the D3 Edge decision endpoint: one call per request in, a
`pass` or `block` out — and, on an adapter that enforces [paid
routes](#paid-routes), sometimes an instruction to answer with instead.
There are two dialects of that call. Adapters that
run code send a JSON `POST` (everything below, until the last section);
proxies with a native auth hook send a forward-auth subrequest instead
([the forward-auth dialect](#the-forward-auth-dialect)). This page is
that contract. If you are installing an existing adapter you don't need
it; read it to write a new one, or to understand exactly what leaves
your infrastructure.

Nothing here is negotiated. Each decision call [names the adapter build
that sent it](#naming-your-adapter), and the endpoint accepts
unknown payload fields and adapters must ignore unknown response fields,
so the contract grows additively — but a field that exists means what it
says here.

## The call

```
POST https://edge-api.d3.com/v1/decision
Authorization: Bearer <your adapter key>
Content-Type: application/json
dna-adapter: <type>:<version>
```

The key is per-org, created in the dashboard, and carries the org that
scopes every policy lookup. It is not host-scoped: one key may report any
host you own.

One call per request, on the request path, with a hard timeout you
choose — each recipe in this repo documents its own default. The
[same-site MCP relay](#same-site-mcp-relay) bypasses this call entirely.
An adapter that enforces [paid routes](#paid-routes) keeps a second, much
larger budget for the requests that present a payment.

### Naming your adapter

`dna-adapter` names the build that sent the call, on both dialects. The
endpoint records it, and for one of our types below looks up what that
build can do. Any other adapter sends a type of its own, such as
`my-proxy:1.0.0`.

| Type                | Integration                                                        | Calls              |
| ------------------- | ------------------------------------------------------------------ | ------------------ |
| `cloudflare`        | `@d3-inc/d3-dna-cloudflare-adapter`                                | `/v1/decision`     |
| `vercel-middleware` | `@d3-inc/d3-dna-vercel-middleware`'s middleware                    | `/v1/decision`     |
| `vercel-mcp`        | `@d3-inc/d3-dna-vercel-middleware`'s `withD3Mcp`                   | `/v1/decision`     |
| `snippet`           | [`cloudflare-snippet/snippet.js`](./cloudflare-snippet/snippet.js) | `/v1/decision`     |
| `openresty`         | [`openresty/`](./openresty/)                                       | `/v1/decision`     |
| `wordpress`         | [`wordpress/`](./wordpress/)                                       | `/v1/decision`     |
| `lambda-edge`       | [`packages/lambda-edge`](./packages/lambda-edge/)                  | `/v1/decision`     |
| `caddy-module`      | [`caddy-module/`](./caddy-module/)                                 | `/v1/decision`     |
| `caddy`             | [`caddy/dna.caddy`](./caddy/dna.caddy)                             | `/v1/forward-auth` |
| `nginx`             | [`nginx-auth-request/`](./nginx-auth-request/)                     | `/v1/forward-auth` |

The version is semver and orders by its precedence: a pre-release sits
below its release, and build metadata is ignored. A published package
sends the version its release tag sets, without the tag's `v`. A build
from source sends the nearest release tag reachable from its commit,
without the `v`, then `+` and the commit's short hash of 7 to 12
characters (`0.10.1+5ac94a8`). A recipe hardcodes its version.

The endpoint ignores the header, with no error, when the value is over 64
characters, has no colon, has a type using anything but `a-z`, `0-9` and
`-`, or has a version that is not semver (`v1.0.0` is not). It also
ignores one of our types on an endpoint that type does not call. It reads
such a call, one naming a type it does not know, or a version older than
every one it knows, by its [`adapterSet`](#declaring-what-you-can-do)
alone, so send both.

A copy of this repository that changes what an adapter does must send a
type of its own. Sending ours makes the endpoint answer for what our
build can do, and that site's visitors pay for it.

## Request

| Field                              | Type                            | Required | Meaning                                                                                                                               |
| ---------------------------------- | ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `method`                           | string                          | yes      | The agent's HTTP method.                                                                                                              |
| `url`                              | string                          | yes      | Request target: path plus query, e.g. `/search?q=1`. Not an absolute URL.                                                             |
| `host`                             | string                          | yes      | The `Host` / authority the agent addressed.                                                                                           |
| `headers`                          | object                          | yes      | Lowercase-keyed subset of the agent's headers — see below.                                                                            |
| `requestId`                        | string (≤64)                    | no       | Your correlation id. Links this decision to an outcome report and to logs.                                                            |
| `ip`                               | string                          | no       | The connection's address, never one from a header — see **Behind Cloudflare**. Used for fingerprint matching, then hashed or dropped. |
| `timestamp`                        | ISO-8601 or epoch sec           | no       | When you observed the request. Informational.                                                                                         |
| `adapterSet`                       | positive integer                | no       | What you do with the answer — see **Declaring what you can do**. Absent means nothing.                                                |
| `supportsSiteMcp`                  | `true`                          | no       | This install can serve the [same-site MCP relay](#same-site-mcp-relay) on this origin.                                                |
| `supportsSiteMcpOAuth`             | `true`                          | no       | The same-site MCP relay can forward DNA Pay reader tokens and return OAuth challenges.                                                |
| `profileId`                        | string                          | no       | The id of the [profile](#the-profile) you hold for this host. Absent when you hold none.                                              |
| `again`                            | `true`                          | no       | This call answers an [`again`](#again).                                                                                               |
| `body`                             | object                          | no       | The request's [body](#the-request-body), or why it was kept back. Absent unless DNA asked or the site keeps bodies back.              |
| `cookies`                          | object                          | no       | From revision 2: cookie values by name — see **Forwarding everything**.                                                               |
| `held`                             | `{ headers, cookies }` string[] | no       | Names on this request whose value [stays at the site](#what-stays-at-the-site). Absent when there are none.                           |
| `droppedHeaders`, `droppedCookies` | string[]                        | no       | Names sent but dropped for length.                                                                                                    |
| `droppedUnlisted`                  | `{ headers, cookies }` booleans | no       | More drops than a list holds: any unlisted name may have been sent.                                                                   |
| `excluded`                         | `{ headers, cookies }` string[] | no       | The names the site keeps back, so they read as withheld, not absent.                                                                  |
| `mcp`                              | `{ method?, tool?, source }`    | no       | From revision 3: the MCP call, read from the body or the `Mcp-*` headers.                                                             |

`url` carries the query because signatures may cover `@query`; strip
nothing. `host` must be the authority the agent used, not your origin's
internal hostname — policy is per `(org, host)`.

### Which headers to forward

Exactly these, when present. A signature covering a header outside this
list comes back `missing-headers`:

```
signature  signature-input  signature-agent  user-agent
content-digest  sec-purpose  x-purpose  purpose
```

Forwarding fewer breaks verification. Below revision 2, forward nothing
else: no cookies, no `authorization`.

### Forwarding everything

From revision 2 an adapter forwards every header and names every cookie so
rules can read them, minus three sets:

- **Never sent:** `authorization`, `proxy-authorization`, `cookie` (cookies
  go by name in `cookies`), the hop headers, `mcp-param-dna-key`, and the
  platform's own credentials (`x-vercel-oidc-token`, `cf-access-*`).
- **The site's exclusions:** `DNA_EXCLUDE_HEADERS` and `DNA_EXCLUDE_COOKIES`,
  echoed by name in `excluded`.
- **Our two cookies,** which ride headers of their own (below).

A value without a cap of its own stops at 2048 chars, and those values
together at 16 384; past either, the longest go first and each is named in
`droppedHeaders` or `droppedCookies`. [Our own cookies](#our-names) are
outside both, since a jar full of a site's cookies would otherwise decide
whether ours arrived. Past 128 names a list stops and
`droppedUnlisted` says so; an exclusion list past 128 is echoed capped, with
`droppedUnlisted` set, and every name on it is still withheld. The endpoint
then reads every unlisted name of that kind as withheld, so a rule on one the
request lacks is skipped; an adapter warns once when a site's list is that
long. The endpoint reads these values for rules and does not store them.

### What stays at the site

Some values are credentials for the site, so the adapter sends their names
alone, in `held`, until the endpoint asks for one by name:

- **Every cookie** but [ours](#our-names).
- **Every header whose name contains** `auth`, `token`, `secret`, `key`,
  `session`, `cookie`, `passw`, `csrf`, `xsrf`, `jwt`, `credential`, `oidc`
  or `nonce`. Four names are exempt, `payment-authorization`,
  `x-ans-status-token`, `idempotency-key` and `signature-key`, and so is
  any name starting `sec-`.

```json
"cookies": { "__Secure-d3visitor": "…" },
"held": { "headers": ["x-api-key"], "cookies": ["session", "tier"] }
```

`held` names what is on this request. `excluded` echoes the site's setting,
whether or not the name is there. A name is never in both, and a name never
forwarded is in neither. Name a repeated cookie once. Leave out a name longer
than 256 characters. Past 128 names a list stops and `droppedUnlisted` says so.

Three things send a held value, each by exact name:

| Asked by                                         | For                                  |
| ------------------------------------------------ | ------------------------------------ |
| The site: `DNA_SEND_HEADERS`, `DNA_SEND_COOKIES` | Every call                           |
| The profile's [`sendValues`](#held-values)       | Every call while the profile is held |
| An [`again`](#again) naming `values`             | That one call                        |

A value asked for then travels as any other: in `headers` or `cookies`, under
the caps above, and named in `droppedHeaders` or `droppedCookies` past them.
Nothing asks past the site's exclusions or the names never sent. An adapter
that holds no profile and makes no second call can only be asked by the site.

The endpoint reads a held name as present, with a value it does not know. A
rule on whether the name exists still decides, and a rule on its value waits
for the value. Where it cannot get one, the value equals nothing: a block or
charge on "is not" applies, and one on "is" does not.

The same values stay out of `debugHeaders`, and out of a [relay](#relay)
unless it carries the site's credentials.

An adapter that enforces [paid routes](#paid-routes) forwards four more
groups, each with a length past which the value is dropped rather than
sent:

| Header                                                          | Cap  | Why                                             |
| --------------------------------------------------------------- | ---- | ----------------------------------------------- |
| `accept`                                                        | 256  | Agent or browser — picks the `402` or the `302` |
| `sec-fetch-mode`, `sec-fetch-dest`, `upgrade-insecure-requests` | 32   | The same, for a navigating browser              |
| `payment-signature`, `x-payment`                                | 4096 | x402, two names because v2 renamed the header   |
| `payment-authorization`                                         | 4096 | An MPP credential or a D3 Pay credential        |

Plus `d3pay-session`, which is not a client header at all — see
[the credential](#the-credential).

### Our names

Every cookie named `__Host-d3` or `__Secure-d3` followed by a lowercase
letter, and every URL parameter named `d3pay_*`, is ours, for example
`__Host-d3pay`, `__Host-d3person`, `__Secure-d3visitor`, `__Host-d3visitor` and
`d3pay_handoff`.
Names compare exactly: a cookie's trimmed, a parameter's percent-decoded, case
included. A site's own cookie or parameter in that space reads as ours, so a
site must not name its own that way.

Two things follow, and an adapter owes both. **None of them reaches the
origin** — the cookie leaves the `Cookie` header and the parameter leaves the
URL, on a pass and on fail-open alike, whether or not a credential is beside
it. And they **ride outside the shared caps** above, so a site's own cookies
can never crowd one out: the browser sends `Path=/` cookies last, which is
where a freshly set one of ours sits.

The prefix is a label no browser enforces, so any script on the site can mint a
name wearing it. An adapter therefore keeps a place for the three we set — each
under the 2048-char value cap, and named in `droppedCookies` if it is longer —
and forwards at most eight other names wearing the prefix, up to 4096 chars of
name and value between them. The rest are dropped and **not** named: a list of
them would overflow `droppedCookies`, which the endpoint reads as any cookie of
ours possibly being missing.

### `content-digest` is yours to compute, never to relay

RFC 9421 signatures cover headers, never body bytes. A signed request
binds its body only indirectly, through an RFC 9530 `Content-Digest`
header that the signature covers. So the digest the client sends is a
_claim_: relaying it verbatim would let a tampered body verify.

An adapter computes the digest itself over the bytes it actually
received, and overwrites whatever the client claimed:

- Body present → `content-digest: sha-256=:<base64 of SHA-256>:`
- No body, but a claimed digest → overwrite with the digest of the empty
  body. An empty body must not smuggle a forged claim through.
- No body and no claim → send no `content-digest` at all. Adding one
  fails body-less signed requests as `insufficient-coverage`.
- Body too large to hash within your limits → **strip** the header. The
  request then classifies as unverified, which is honest; forwarding an
  unchecked claim is not.

`GET` and `HEAD` never have a body worth hashing, which is nearly all
agent traffic.

### Behind Cloudflare

A site behind Cloudflare's proxy sees Cloudflare's edge as every visitor.
On the decision endpoint, send that connection address as `ip` all the
same, and never resolve `CF-Connecting-IP` yourself: DNA reads the
visitor's address from `cf-connecting-ip` only when

- `ip` is in Cloudflare's published ranges;
- no `cf-worker` was sent, dropped for length or excluded, because a
  Cloudflare Worker can set `CF-Connecting-IP` on a request to any origin;
- the header holds one public address;
- the build is one of [our types](#naming-your-adapter) that forwards
  header names as they arrived.

Forward both headers under their own names, as forwarding everything does.
A build that names no type of ours keeps the address it sent. So does one
that reads headers through CGI variables, as PHP does: there a visitor's
`cf_connecting_ip` and Cloudflare's `CF-Connecting-IP` are one name. A
forward-auth recipe renames both, as [its section](#the-forward-auth-dialect)
says.

## Response

`200` with a JSON decision:

| Field          | Type                             | Meaning                                                                         |
| -------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| `action`       | `"pass"` \| `"block"`            | What to do. The only field an adapter must handle.                              |
| `policyAction` | `"allow"`/`"block"`/`"log-only"` | What the matched rule asked for. `log-only` yields `pass`.                      |
| `ruleId`       | string                           | The rule that decided. Absent when the org default decided.                     |
| `verdict`      | object                           | How the agent was classified — see below.                                       |
| `failOpen`     | boolean                          | Set when the endpoint itself fell back rather than evaluating.                  |
| `payment`      | object                           | An answer to send instead of reaching the origin — [paid routes](#paid-routes). |
| `profile`      | object \| `null`                 | Replaces the [profile](#the-profile) you hold for this host. `null` drops it.   |
| `again`        | object                           | Call once more, with the profile this answer carries. See [`again`](#again).    |
| `plan`         | object                           | Steps for this request and its response. See [the plan](#the-plan).             |

Treat any `action` that is neither `pass` nor `block` as a failure and
apply your fail mode. Do not invent a default.

### The verdict

Rich, and mostly for logging and response headers rather than
enforcement. The fields adapters generally surface:

| Field           | Meaning                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `tier`          | `proven` \| `claimed` \| `derived` \| `spoofed` \| `unverified`, strongest first.                  |
| `identity`      | Canonical agent name when known, else the claimed `Signature-Agent` hostname. Absent on `spoofed`. |
| `impersonating` | On `spoofed` only: the agent whose name the request used.                                          |
| `reason`        | `ok`, or why verification did not reach `proven` (`expired`, `unknown-key`, …).                    |
| `purpose`       | The purposes we assert this agent serves.                                                          |

Unsigned traffic is classified, not rejected: no signature means a
`derived`, `spoofed`, or `unverified` verdict, and policy decides from
there.

### Errors

`401` or `503` with `{ "error": "<reason>" }` — `unknown-key`, `expired`,
`revoked`, or `not-configured`. There is no `403`; a valid key may report
any host.

**Log the reason.** A dead or revoked key looks exactly like a working
site once you fail open, and that log line in your own platform logs is
how it gets diagnosed.

## What an adapter must do

The protocol is half the contract; the rest is behavior every adapter in
this repo implements identically.

1. **Fail open.** A timeout, transport error, non-`200`, or unparseable
   response passes the request through. Enforcement breaking must never
   take the site down. A `closed` fail mode is worth offering as an
   opt-in, never as the default.
2. **Bound the call.** A hard timeout, not a socket default. If the
   platform cannot enforce one, it cannot host a correct adapter.
3. **Ship a kill switch.** An unset decision endpoint means no call and no
   dependency on us. Our headers, cookies and URL params still come off, by
   name. The body goes as sent: a switch that still parses and rewrites
   bodies may not switch a fault off. So an MCP key in `_meta` or
   `dna_account_key` reaches the origin of a site with DNA off, and an agent
   learns those routes only from an unpaid result, which an off adapter
   never sends.
4. **Block with `403`** and a JSON body:
   ```json
   { "blocked": true, "ruleId": "…", "tier": "…", "identity": "…" }
   ```
5. **Tag every response** with `x-d3-edge`: `pass`, `block`, `fail-open`,
   `fail-closed`, `unsampled` or `disabled` — plus `payment-required`,
   `payment-redirect` and `payment-stub` on an adapter that enforces
   [paid routes](#paid-routes), `local-block` on one that holds a
   [profile](#the-profile), and `relay` on one that serves a
   [relay](#relay).

Passed traffic then flows to the origin without touching our
infrastructure.

## Paid routes

A site can put a price on a route, and the decision endpoint then answers
with an instruction instead of a verdict. This part of the contract is
**optional**: an adapter that ignores `decision.payment` keeps working
exactly as described above, and the cost it pays is that a priced route
is served free. Implement it or don't — but there is no half of it that
is safe.

The enforcement point never decodes a credential, never learns what a
facilitator is, and never sees the protocol's own header names. It
recognizes presence, picks a budget, forwards one value, and copies back
a status, some headers and a string.

### The credential

A payment rides in one of three places, and an adapter that reads only
some of them is wrong in a way that is hard to see — the missing case
gets the hot-path budget, overruns it, and comes back a block:

| Where                                    | Shape                                                                                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Payment-Authorization: Payment <token>` | ≤4096 chars. For an agent with no cookie jar.                                                                                                       |
| `Payment-Signature` / `X-Payment`        | ≤4096 chars. x402.                                                                                                                                  |
| `Cookie: __Host-d3pay=<token>`           | ≤4096 chars. The site's own first-party cookie.                                                                                                     |
| `?d3pay_handoff=<id>.<sig>` on the URL   | 22 base64url chars, `.`, 43 more. A redemption.                                                                                                     |
| An MCP call's `_meta`, from revision 3   | `x402/payment` (forwarded base64 as `payment-signature`) or `dna.d3.com/key` (as `payment-authorization`). Removed from the body before the origin. |

The cookie is forwarded **by name, as a header of our own**:
`d3pay-session: <value>`. The raw `Cookie` header is the site's and
never travels. The browser-check pass `__Host-d3person` travels the same
way, as `d3pay-person`, also up to 4096 characters. The endpoint hands
either one past 64 characters only to a build it knows forwards it (one of
[our types](#naming-your-adapter), at a version that does): a build
published before this cap drops a longer one.

An MCP call too large to read (over 1 MiB) whose body names one of these
`_meta` keys or the `dna_account_key` argument cannot be stripped, so it is
answered `413 { "error": "mcp_call_too_large" }` and reaches neither the
endpoint nor the origin. So is a body that is JSON-RPC at its top level but
was not read as one call (a batch, or a call sent under another content type)
and carries one of them where a call does: it is answered
`400 { "error": "mcp_call_unreadable", "detail": … }`, the endpoint's own
answer for such a call. A body that only holds a call inside it, such as an
upload or a document, is left alone, and a compressed body is not searched.

Presence is checked against the caps and nothing else. A value past its
cap is not a payment.

### Declaring what you can do

Some answers are a round trip. The browser check answers a visitor with a
page carrying a script, the browser comes back with what it found, and we
serve it with a cookie the next request has to carry. An enforcement point
that cannot carry that cookie would show the check forever and never finish
it, so the endpoint will not start one unless you say you can.

`adapterSet` is how you say it. Send the highest revision you honour in
full. Send nothing if you honour none — that is the safe answer, and the
one the endpoint assumes.

| Revision | You assert that you                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1        | forward `Cookie: __Host-d3person` as `d3pay-person`; append the answer's `Set-Cookie` to the origin's response rather than replacing it; and strip `d3pay_browser` from the URL before the origin |
| 2        | all of 1, and [forward everything](#forwarding-everything) but the never-sent, the site's exclusions and our two cookies                                                                          |
| 3        | all of 2, and lift an MCP call's payment out of `_meta`, strip it before the origin, answer a `json-rpc` instruction, and put `meta` and the key argument on a JSON-RPC result                    |

All or nothing. A copy of this repository that drops any one of the three
must not claim `1` — the cost falls on that site's own visitors, who get
checked on every page instead of once a day, and whose answer ends up in
the origin's access log as a query parameter.

The pass is **not** a payment. It never buys the budget below.

### The budget

A request presenting a payment gets a second, much larger timeout —
**15 s**, against the hot path's 5 s. Settlement happens inside that call and the caller is waiting
for it. The hot-path budget on a redemption is a
guaranteed timeout, and with `DNA_FAIL_MODE=closed` a guaranteed `403` for
someone who just paid.

### The answer

`decision.payment` is an instruction, not a decision to make:

| Field        | Meaning                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `status`     | Answer with this instead of reaching the origin. Absent ⇒ pass on.                             |
| `headers`    | Headers to put on the answer, or on the origin's response.                                     |
| `body`       | Already serialized. Ignored when `status` is absent.                                           |
| `bodyKind`   | `json-rpc`: answer `200` with `{ jsonrpc, id, result: body }`, `id` from the call. Revision 3. |
| `meta`       | On a pass, merged into a JSON-RPC result's `_meta`: the receipt. Revision 3.                   |
| `setCookies` | Up to 2 more `Set-Cookie` values, each its own header after the one in `headers`.              |

The endpoint sends `setCookies` only to a build it knows emits them (one
of [our types](#naming-your-adapter), at a version that does). Any other
adapter gets at most the one `Set-Cookie` in `headers`.

Send it verbatim, plus your `x-d3-edge` tag, and `cache-control: no-store`
unless `headers` names its own `cache-control`: DNA also answers with
public files this way. Two rules the adapter owns:

- **A redirect (`3xx`) carries no body and no `content-type`.** A JSON
  type on a redirect misleads the client that follows it.
- **Re-check every header name and value** before it reaches a header
  table — token characters only, printable ASCII only, dropped rather
  than escaped. These values are provider and tenant authored, and your
  adapter is the last place before the wire.

Tag a `402` `payment-required`, a `3xx` `payment-redirect`, and anything
else `fail-closed`.

### Failing closed, exactly here

**A request presenting a payment never falls open.** Whatever the fail
mode says, a decision call that times out or errors on such a request
answers:

```
502  { "error": "payment_unavailable" }
```

The body may also say what the caller does next, with a `Retry-After` header.
An adapter passes these on as DNA sends them. One that adds them itself, after
its own call got no answer, says `unknown`: DNA may have taken the payment.

| Field         | Value                                                                 |
| ------------- | --------------------------------------------------------------------- |
| `money_moved` | `no`: nothing was sent to be settled. `unknown`: it may have been.    |
| `retry`       | `same_payment`: wait, then send the same signed payment, not another. |
| `detail`      | The same in words.                                                    |

Fail-open exists so enforcement breaking cannot take a site down. It
does not extend to a page that is priced and may already have been
charged for: serving that free is the failure, not the `502`.

### Passing clean, returning rich

On a pass, the origin must see no credential it could replay. Before
forwarding: delete the payment headers, remove `__Host-d3pay` from the
`Cookie` header and leave every other cookie alone, and drop
`d3pay_handoff` from the URL. Do this whether or not the request counted
as presenting a payment — an oversized value is not a payment, and it
still must not reach the origin.

Then put `payment.headers` on the origin's own response. `Set-Cookie`
and `Access-Control-Expose-Headers` are **appended**; everything else is
set. Each `setCookies` value is appended too, as a `Set-Cookie` of its
own. Replacing the origin's `Set-Cookie` would log the visitor out of
the site to hand them ours, and replacing its CORS list would revoke a
browser's access to headers the site deliberately exposed.

## Same-site MCP relay

Vercel middleware, the full OpenResty install and customer Cloudflare Workers
without a `POLICY_WORKER` service binding require a companion policy endpoint.
Each sets the top-level `supportsSiteMcp: true` on ordinary
decisions when the site uses HTTPS on the default port and the adapter has
an API key and HTTPS policy endpoint. Older endpoints ignore the field. Its absence
means no public relay support, regardless of `adapterSet`, build version or
visitor headers. Service bindings keep their own routing and capability checks.

Cloudflare Workers and Vercel middleware also send `supportsSiteMcpOAuth: true`
when they send `supportsSiteMcp: true` and the site allows both `Authorization`
and `X-D3-Reader-Authorization`. This describes the install even on anonymous
requests. Require both flags before advertising reader sign-in on the site.
If the OAuth flag is absent, keep public tools available on the relay and
use hosted sign-in where available.

Caddy uses the same relay with its [forward-auth signal](#revision-2).
It streams JSON responses through its payment gateway with a 30-second
upstream read timeout. The gateway accepts only the response statuses and
headers listed below. Pay enforces the message size.

DNA controls discovery. Advertise the same-site URL only when the relay is
available, the install declares support and the organization is enabled for
this site. Otherwise keep the hosted URL.

The adapter reserves exactly `/.well-known/d3/mcp`. It requires HTTPS on the
default port and, if present, an `Origin` equal to the request URL's origin.
It sends one request to `/v1/site-mcp` on the configured decision endpoint's
origin, with no query, sampling, decision or outcome report.

```http
POST /v1/site-mcp HTTP/1.1
Authorization: Bearer <adapter key>
X-D3-Reader-Authorization: Bearer d3pay_at_<reader access token suffix>
X-D3-Site-Host: www.example.com
Content-Type: application/json
Mcp-Session-Id: <session returned by initialize>
```

- `POST` sends the original JSON-RPC body. The OpenResty relay rejects
  messages over 64 KiB before copying the body into Lua. For chunked
  requests nginx buffers the body under the site's existing limits first.
  `DELETE` ends a session with no body. Other methods get `405` with
  `Allow: POST, DELETE`.
- The adapter sets the hostname from the site URL. It copies only `Accept`,
  `Content-Type`, `Mcp-Session-Id`, `Mcp-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and `User-Agent`,
  and carries the platform IP (Cloudflare's `CF-Connecting-IP`, Vercel's
  `X-Real-IP` or OpenResty's `remote_addr`) as `X-D3-Real-IP`. Site header
  exclusions apply. Excluding content type, session ID or protocol version
  disables the relay. Stateless calls require `Mcp-Method` and tool calls also require `Mcp-Name`.
  Excluding either still allows session-based calls. Cookies and site credentials stay off this call.
- On the reserved path only, Cloudflare Workers and Vercel middleware can set
  `X-D3-Reader-Authorization` from the caller's `Authorization`. Accept one
  Bearer token with the case-sensitive prefix `d3pay_at_` and a nonempty
  suffix of ASCII letters, digits, `_` or `-` (256 characters total at most).
  Ignore any client-supplied `X-D3-Reader-Authorization`. Omit the header if
  the token is missing or malformed, or the site excludes either header name.
  Public calls still work. This relay does not use `DNA_RELAY_CARRY`.
- Before reading the body, authenticate the adapter key to identify the
  organization. Validate and normalize `X-D3-Site-Host` to select the site
  within that organization. The key is organization-wide and does not prove
  domain ownership. Check enablement on every call. Return `404` for an
  invalid hostname or a disabled site and `503` when the lookup fails.
  Rebuild `https://<hostname>/.well-known/d3/mcp` for Pay with only the MCP
  headers above and the caller IP restored from `X-D3-Real-IP` for rate
  limiting. Pass the optional reader bearer separately to Pay for validation.
  Pay enforces the message limit and handles sessions. Keep the adapter key
  at the policy endpoint.
- After authenticating the adapter, the policy endpoint sets
  `X-D3-Reader-Challenge: 1` only on a reader `401` or `403` from Pay with a
  Bearer challenge in `WWW-Authenticate`. Never copy the marker from a request
  or set it on an adapter authentication error. Cloudflare Workers and Vercel
  middleware return the marked status and challenge with `Cache-Control: no-store`
  and an empty body. They discard the marker and any upstream body. Other
  `401` or `403` relay responses become `503` without a challenge.
- Return JSON as `application/json` with status `200`, `400`, `404`, `413`,
  `415` or `429`. Notifications return an empty `202` and session deletion
  an empty `204`. The adapter passes back only `Mcp-Session-Id`,
  `Mcp-Protocol-Version` and `Retry-After` on JSON responses. It sets
  `Cache-Control: no-store` on every response and `nosniff` on JSON.
- A rejected site origin gets `403`. A disabled or absent relay gets `404`.
  Cloudflare and OpenResty allow 30 seconds for the entire response. Vercel allows 23
  seconds and requires Pay to finish its status wait earlier. These three buffer
  up to 4 MiB of JSON before replying.
  A timeout, oversized reply, redirect, adapter authentication failure,
  unexpected response or transport failure gets `503`. No request to this
  path falls through to the site, even when the adapter is off.

## Sampling

An adapter may send only a share of requests; the rest reach the origin
with no call. D3 scales counts back up only if it knows that share:

- **If you sample, send the rate on every call** — the rate the request
  was drawn at, e.g. `0.25`. A request sent outside the draw sends `1`.
- **If you don't sample, send nothing.** Absent reads as `1`.
- **Draw at 1/n.** The endpoint accepts `0.001` to `1` and reads it as
  `1 / round(1 / rate)`, so each call counts a whole number of requests;
  anything else is dropped and read as `1`.

| Dialect                                   | Where the rate rides                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [Decision `POST`](#the-call)              | `x-d3-sample-rate` on the `POST`, beside `Authorization`, e.g. `x-d3-sample-rate: 0.25`. Not a payload field. |
| [Forward-auth](#the-forward-auth-dialect) | `?sample_rate=` on the side-request's URI. Never a header: the proxy copies the visitor's headers onto it.    |

Which requests skip the draw:

| Request                                  | Sent                 | Why                                                          |
| ---------------------------------------- | -------------------- | ------------------------------------------------------------ |
| Presenting a payment                     | Always — a must      | Unsampled, someone paid for a page served to everybody free. |
| Carrying `Signature` / `Signature-Input` | Recommended          | The traffic D3 Edge exists for, at tiny volume.              |
| The host's [call a minute](#the-profile) | If you hold profiles | Skipped requests never learn that a page is priced now.      |

Adapters serving DNA's site endpoints always handle `/.well-known/d3/*`
and `/.well-known/poppy.json` outside the draw. The Cloudflare Worker,
Vercel Routing Middleware and Lambda@Edge adapters also exempt
`/.well-known/oauth-protected-resource` and all its subpaths, including
`/.well-known/oauth-protected-resource/.well-known/d3/mcp`. Use the original
request path before rewrites. Checks, payment links and OAuth discovery
must keep working even when the site samples other paths.
Send rate `1` on these decisions when sampling is configured. The MCP
relay still runs directly, without a decision.

Sampling still costs a site with prices: an unsampled request on a
priced route is served free. That is inherent to ramping, and it argues
for full coverage once you price anything. A [profile](#the-profile)'s
sample rules can keep priced paths out of the draw.

## The profile

A profile tells an adapter what to do before it calls: which requests to
block itself, and at what rate to draw each request. It rides on a
decision, and you keep it for the host until its life runs out. Only a
build whose `dna-adapter` names a version with the `profile` mechanism
gets one; any other build is never sent one.

Keep it under the host as the endpoint reads it: lowercase, without its
port or trailing dots. A host holding anything but `a-z 0-9 . _ -`, or an
IPv6 literal, holds none and takes the call. The endpoint sends the same
profile for every spelling of a host, so a store keyed by the spelling
lets a visitor naming many ports fill it and push the site's profile out.

```json
{
  "id": "7f3a",
  "ttlSeconds": 300,
  "rules": [
    { "id": "env", "then": "block", "match": { "path": { "op": "exact", "value": "/.env" } } },
    {
      "id": "priced",
      "then": "sample",
      "rate": 1,
      "match": { "path": { "op": "prefix", "value": "/premium" } }
    },
    { "id": "default", "then": "sample", "rate": 0.25, "match": {} }
  ],
  "budgets": { "decisionMs": 5000, "payingMs": 15000 }
}
```

| Field         | Meaning                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | 1 to 64 of `A-Z a-z 0-9 _ -`. Send it back as `profileId` on every call for the host.                                                                    |
| `ttlSeconds`  | 1 to 3600, default 300. Drop the profile once it has passed.                                                                                             |
| `rules`       | Up to 64. Several may share an id: the site rule they come from, which the `403` names. The first rule that matches decides; with none, nothing changes. |
| `budgets`     | Decision budgets in ms, for an ordinary request and a paying one: whole, 1 to 600000. A larger one refuses the profile. Optional.                        |
| `credentials` | More ways a request [pays](#credentials). Optional.                                                                                                      |
| `sendBody`    | Requests whose [body](#the-request-body) goes with the call. Optional.                                                                                   |
| `sendValues`  | [Held values](#held-values) that go with every call for the host. Optional.                                                                              |
| `standing`    | Response steps for every matching answer from the origin. See [standing steps](#standing-steps). Optional.                                               |

**All or nothing.** Refuse the whole profile, and drop the one you held,
when any field in this table is not exactly as this section says: an
unknown test or action, a value past a limit, a name the endpoint cannot
read, or more than 16 KB of UTF-8 in all. One skipped rule could be the
rate-1 rule that keeps a priced path from being served free.

Ignore a top-level field this table does not name: a later contract may
add one, and only for what is safe to skip. A build without the `standing`
mechanism ignores that field the same way. Its bytes still count.

### Rules

| `then`   | Also carries                        | You                                                                                                                                            |
| -------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `block`  | —                                   | Answer the [`403`](#what-an-adapter-must-do) yourself with `ruleId`, tag it `local-block`, and never call.                                     |
| `sample` | `rate`                              | Draw the request at `rate`, exactly 1/n from `1` to `0.001`, in place of your own setting. Refuse a rate you would have to round.              |
| `relay`  | `to`, `budgetMs`, `onFail`, `carry` | Send the request to DNA's [relay](#relay) instead of calling, and serve its answer. A build without the `relay` mechanism refuses the profile. |

A sample rule with an empty `match` sets the rate for every request that
no rule before it matched. Local blocks are not reported to the
endpoint.

**A block or relay rule must name paths.** It needs a `path` test, and
one that covers every path makes the profile invalid: a `prefix` of `/`,
or a `suffix` or `contains` of `/`. A block or relay on every path would
take the site down and stop the calls that could correct it.

**Give the call one request a minute.** When a host has had no call for 60
seconds, a request that would take none still takes it, drawn at 1. That is
a request a block or relay rule matches, or one the draw could skip. One
request claims the turn, before the draw. A profile that blocks, relays or
skips too much is then replaced within a minute.

- **Holding no profile, call at once.** The first request on a host, and the
  first after its profile ran out, claims a turn. The site's own low rate
  would otherwise skip a priced path until a request happened to be drawn.
- **When that call fails, answer as you would have without it:** the `403`,
  the relay, or the origin, even where the site fails closed. A request
  presenting a payment is still answered `502`.

A `match` holds up to five tests, and every one present must hold:

| Test     | Shape                          | Reads                                                             |
| -------- | ------------------------------ | ----------------------------------------------------------------- |
| `path`   | `{ "op", "value" }`            | The canonical path, below.                                        |
| `method` | `["GET", "HEAD"]`              | The method, uppercase.                                            |
| `header` | `{ "<lowercase name>": test }` | The header's value. Up to 16 names.                               |
| `query`  | `{ "<name>": test }`           | Every value the parameter has; one satisfying the test is enough. |
| `cookie` | `{ "<name>": test }`           | The first cookie of that name, as you read it to forward.         |

A name the endpoint cannot read makes the profile invalid: a header it is
never sent (`Cookie`, `Authorization`, `Host` and the rest of
`NEVER_FORWARDED_HEADERS`), one you write yourself (our credential
headers, `content-digest`, `mcp-method`, `mcp-name`, `d3-visitor`), a
query name holding `%`, `+`, `&`, `=`, `;`, `#` or a space, and a cookie
of ours.

Each test means what the standard it is named after means. Rules are
read in order and the first match decides, as in Envoy's
[unified matcher](https://www.envoyproxy.io/docs/envoy/latest/xds/type/matcher/v3/matcher.proto)
`matcher_list`.

| `op`       | Shape                       | Means                                                                                                                                                                            |
| ---------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`    | `{ "op", "value" }`         | The whole value equals `value`. Envoy [string matcher](https://www.envoyproxy.io/docs/envoy/latest/api-v3/type/matcher/v3/string.proto) `exact`; on a path, Gateway API `Exact`. |
| `prefix`   | `{ "op", "value" }`         | On a value, it starts with `value`: Envoy `prefix`. On a path, whole segments: Gateway API `PathPrefix`, so `/premium` covers `/premium/a`, never `/premiumfoo`.                 |
| `suffix`   | `{ "op", "value" }`         | It ends with `value`. Envoy `suffix`.                                                                                                                                            |
| `contains` | `{ "op", "value" }`         | It holds `value`. Envoy `contains`.                                                                                                                                              |
| `in`       | `{ "op", "values": [...] }` | It equals one of `values`. Value tests only.                                                                                                                                     |
| `present`  | `{ "op" }`                  | The name has a value. Envoy header matcher `present_match`. Value tests only.                                                                                                    |
| `absent`   | `{ "op" }`                  | The name has no value. Value tests only, and held only within the limits below.                                                                                                  |

Where we differ from those standards: every comparison is case-sensitive,
there is no regular expression and no negation, a path is the canonical
path below, and on any doubt a test does not hold. Every value is 1 to
1024 printable ASCII characters.

### On any doubt, nothing matches

The endpoint applies the same rules when you call, so a rule you skip
costs a call and nothing else. A rule that matches where the endpoint's
would not blocks a visitor the site never meant to. So:

- **Read the path the endpoint's way, or not at all.** Take the URL's
  path, resolve `.` and `..` segments and drop empty ones. A path holding
  `%`, `\`, `;`, `#`, `?`, or anything outside printable ASCII is read
  by no rule. Draw it at the highest rate a sample rule could give it: one
  with a path test, or one whose other tests hold. A priced path written
  `/premium/%61` then stays out of the draw. With no such rule, your own
  rate applies.
- **Never match a well-known page.** That is anything under
  `/.well-known/`, `/robots.txt`, `/sitemap*.xml`, `/llms.txt`,
  `/llms-full.txt`, `/favicon.ico`, `/apple-touch-icon*.png`,
  `/manifest.json`, `/site.webmanifest`, `/ads.txt`, `/app-ads.txt`,
  `/security.txt` and `/humans.txt`. DNA, certificate renewals and the
  pages a site's rules can exempt must always get through.
- **Never match a name the site excluded,** nor a cookie or parameter of
  ours.
- **Never match a cookie value holding `%`.** The endpoint compares the
  decoded value.
- **Hold `absent` only on a request with 128 headers or fewer** (128
  cookies for a cookie test), and 128 excluded names or fewer. Past that,
  forwarding may drop a name without naming it, and the endpoint no longer
  knows it was absent.

### Credentials

`credentials` lists 1 to 8 more ways a request presents a payment. A
request any of them matches is paying, exactly as one carrying a built-in
credential: the paying budget, never drawn out, and never failed open.
That holds from the moment you hold the profile, including one that an
[`again`](#again) answer just carried. Before the first profile arrives,
only the built-in credentials count.

```json
"credentials": [
  { "header": { "x-site-pay": { "op": "present" } } },
  { "cookie": { "site-pass": { "op": "prefix", "value": "v1." } } }
]
```

Each entry is a [`match`](#rules) with exactly one test, on one header or
one cookie, read the same way. Refuse the profile when an entry:

- tests for `absent`, or holds a path, method or query test;
- names a header or cookie a `match` may not name;
- names a header nearly every client sends: `accept`, `accept-encoding`,
  `accept-language`, `cache-control`, `connection`, `content-length`,
  `content-type`, `dnt`, `forwarded`, `origin`, `pragma`, `priority`,
  `referer`, `te`, `true-client-ip`, `upgrade-insecure-requests`,
  `user-agent`, `via`, `x-real-ip`, or any name starting `sec-`,
  `x-forwarded-`, `cf-` or `x-vercel-`. Such a credential would make every
  request pay, and fail closed while DNA is out of reach.

A credential stays on the request: the origin gets the header or cookie
as the visitor sent it. To read its value, the endpoint also names it in
[`sendValues`](#held-values).

### The request body

DNA may ask for a request's body when a rule needs it: to price a quote,
or to read a form or a query the headers do not show. Two things ask:

- **The profile's `sendBody`**: 1 to 8 [`match`](#rules)es, each naming
  paths as a block rule does. A request any of them holds for carries its
  body on the first call.
- **An [`again`](#again) with `"send": ["body"]`**, for one request the
  endpoint met without it.

```json
"sendBody": [{ "path": { "op": "prefix", "value": "/api/quote" }, "method": ["POST"] }]
```

Send it on the call as `body`:

| `body`                        | When                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `{ "base64": "..." }`         | Asked, and the body is at most 1,048,576 bytes. The raw bytes; an empty body is `""`      |
| `{ "omitted": "unreadable" }` | Asked, and your platform could not hand you the whole body, or not in time                |
| `{ "omitted": "too-large" }`  | Asked, and it is larger. Never send part of one                                           |
| `{ "omitted": "site" }`       | The site keeps bodies back. Send this on every call, so the endpoint does not ask in vain |

Otherwise leave `body` out. The endpoint reads the format from the
`Content-Type` you forward, and checks the bytes against the
`content-digest` you compute. The origin gets the body unchanged either
way.

The body travels as the visitor sent it. An MCP call's payment credential
in `_meta` is inside it, whatever name the site keeps back as a header.

### Held values

`sendValues` names the headers and cookies whose value the endpoint's rules
read, among those that [stay at the site](#what-stays-at-the-site):

```json
"sendValues": { "headers": ["x-api-key"], "cookies": ["tier"] }
```

One or both kinds, each 1 to 32 names. A name must be one a `match` may
name. Naming a value that is sent anyway changes nothing.

### Again

A decision may answer `again` when the call lacked something the endpoint
needs, such as the body or a [held value](#what-stays-at-the-site):

```json
{ "action": "pass", "again": { "send": ["body"], "budgetMs": 3000 } }
{ "action": "pass", "again": { "send": ["values"], "values": { "cookies": ["tier"] } } }
```

`send` lists what to add:

- **`body`**: the request's [body](#the-request-body).
- **`values`**: the values of the names in `values`, a `sendValues` of its
  own. Skip a name you may not send, and any past 32 of a kind; the call
  still goes.

Ignore any other name, and a `send` that is not a list. The answer may
carry a `profile` too.

1. Take the profile the answer carries, as from any decision.
2. Build the call again under that profile and with what `send` names,
   with the same `requestId` and `"again": true`, so the endpoint knows not to
   ask twice. A
   [credential](#credentials) the new profile names makes the request
   paying from here on.
3. Send it once, within `budgetMs`, held between the bounds of the
   request's budget: 1,000 to 10,000 ms, or 5,000 to 25,000 ms for a
   paying request. Without a number, use the request's own budget. A
   budget the site set itself wins over `budgetMs`. A platform with a
   deadline of its own (Vercel middleware: 25 s) gives each call, the
   first one too, only the time left before it.
4. Act on that second answer as on any decision.

Honour `again` only when it is an object, on a `pass` with no `payment`;
ignore any other `again`. A second `again` you would honour is a failed
call: answer as you would when the endpoint cannot be reached. Only a
build with the `profile` mechanism is sent `again`.

### What the site keeps

- **`DNA_LOCAL_RULES=false`** ignores every block rule, so every request
  takes the call.
- **A sample rate the site set itself** (`DNA_SAMPLE_RATE`) wins over a
  sample rule with the same rate or a lower one. A rule with a higher
  rate still applies, so a priced path stays out of the site's draw.
- **`DNA_SEND_BODY=false`** keeps every request body back.
- **`DNA_EXCLUDE_HEADERS`** and **`DNA_EXCLUDE_COOKIES`** win over `sendValues`
  and over an `again` for values.
- **A budget the site set itself** wins over `budgets`. Otherwise hold
  `decisionMs` between 1000 and 10000, and `payingMs` between 5000 and 25000.

### What the endpoint sends

The endpoint copies a site rule into a profile only when the adapter can
apply it exactly as the endpoint would. That rule is a block in force,
not a dry run. It covers every agent, so it never offers the browser
check. It has no exceptions, and only exact or prefix paths. No rule above
it could answer the same request another way.

The rules in `packages/protocol/src/vectors/` are the cases an adapter must
answer the same way: `local-rules.json` for matching, `profile-parse.json`
for what to accept, `profile-host.json` for the host it is held under.

## Relay

A relay sends one request to a named DNA service instead of the origin,
and streams the answer back. It needs the `relay` mechanism. It starts in
one of two ways:

| By                              | When                        | Decision call |
| ------------------------------- | --------------------------- | ------------- |
| A profile rule, `then: "relay"` | The rule matches            | None          |
| A plan's last request step      | The decision passes with it | Made          |

A [response step](#response-relay) named `relay` is the other half: it
sends DNA the origin's answer instead of the request.

A forward-auth proxy holds no profile and runs no plan, so there the
decision's answer starts it: [relay by decision](#relay-by-decision).

`to` names the service: `a-z`, then up to 31 of `a-z 0-9 -`. It is a
name, never an address; the endpoint maps it to the service. `budgetMs` is
1,000 to 60,000, 30,000 when absent, and bounds the wait for the answer's
headers; its body then streams. A platform with a deadline of its own
(Vercel middleware: 25 s) cuts it to the time left. A relay rule names
paths, as a [block rule](#rules) does.

```http
POST /v1/relay HTTP/1.1
Authorization: Bearer <adapter key>
X-D3-Relay-Service: markdown
X-D3-Method: POST
X-D3-Host: www.example.com
X-D3-Uri: /pricing?plan=pro
X-D3-Real-Ip: 203.0.113.7
```

- **Where.** `/v1/relay` on the decision URL's origin, over HTTPS. A
  service binding calls it the way it calls a decision.
- **Which request.** The request as the visitor sent it, with a plan's
  request steps applied, however the relay started. DNA reads our
  credentials, so they travel as on a decision call: the payment headers,
  a handoff on the URL, and our two cookies as their headers. The site's
  own credentials never do.
- **Method and body.** The visitor's method, and its body streamed as
  it came.
- **Headers.** The visitor's headers, except: `Authorization`, `Cookie`,
  the framing headers, every name [never forwarded](#forwarding-everything)
  (`mcp-param-dna-key`, `x-vercel-oidc-token`, `cf-access-jwt-assertion`,
  `cf-access-client-id`, `cf-access-client-secret`), every header whose value
  [stays at the site](#what-stays-at-the-site) but `mcp-session-id`, which is
  DNA's own there, every name the site
  keeps back, and any `x-d3-*` or `d3pay-*` name, which only you set.
- **The answer.** Serve it only when it carries `X-D3-Relay: served`:
  its status, its body streamed, and its headers but the framing ones and
  that marker, with `x-d3-edge: relay`. A relay a plan started also gets
  what a pass would put on the origin's answer: the `payment` headers and
  `setCookies`. Anything else, a refusal, a timeout or a network error is
  a failed relay, and pauses the host's relays for 60 seconds: skip relay
  rules, as under `DNA_RELAY=false`, and keep the profile. A relay service
  that is down then costs one request a minute, not every page a rule
  names, and the next call brings a profile that no longer names it.

**A failed relay.** `onFail` says what to serve:

| `onFail`            | A failed relay                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `origin`, or absent | The origin, with `x-d3-edge: fail-open`, on a `GET` or `HEAD`. Any other method already sent its body, so it answers the `502` |
| `error`             | `502` with `{ "error": "relay_unavailable" }` and `x-d3-edge: fail-closed`                                                     |

For a relay a plan started, both answers get the decision's `payment`
headers and `setCookies`, as a pass would: the agent may have paid, and
the receipt is its proof.

**`carry: "all"`.** A relay target may ask to carry the visitor's own
credentials, so DNA can fetch the page that visitor would get, signed in.
Send them only when the site also set `DNA_RELAY_CARRY=true`; it is off
by default. Both locks open, send the visitor's cookies as `Cookie`, the
headers whose value stays at the site, and
their `Authorization` as `X-D3-Carry-Authorization`, since the relay's own
`Authorization` is your key. A header or cookie the site keeps back, our
own cookies (they travel as their headers), the names never forwarded,
framing headers and `Proxy-Authorization` still never travel. DNA uses carried values for
that one request, only toward the same host, path and method.

**Proxying a page.** DNA can fetch the site's own page to edit it, through
a relay rule that names the pages and holds an `absent` test on DNA's fetch
header, so DNA's own fetch is not relayed again:

```json
{
  "id": "proxy",
  "then": "relay",
  "to": "edit",
  "match": { "path": { "op": "prefix", "value": "/blog" }, "header": { "x-dna-fetch": { "op": "absent" } } }
}
```

Nothing else is asked of the adapter: DNA's own fetch takes the decision
call as any other request, and a failed proxy falls back to the origin.

**What the site keeps.** `DNA_RELAY=false` turns every relay off: relay
rules are skipped, and a plan's request goes to the origin, with any
method, since nothing was sent. Under `onFail: "error"` it answers the
`502`.

## The plan

A plan rides on one `pass` and applies to that request alone. Only a
build whose `dna-adapter` names a version with the `plan` mechanism gets
one, and only steps of the mechanisms that version has: `edit-request` for
request steps, `edit-headers` for response steps. A plan on a `block`, on
a `payment` answer, or on the first answer of an [`again`](#again) pair is
never run.

```json
"plan": {
  "request": [
    { "do": "header.set", "name": "x-dna-agent", "value": "GPTBot" },
    { "do": "query.remove", "name": "utm_source" }
  ],
  "response": [
    { "do": "header.append", "name": "link", "value": "</.well-known/poppy.json>; rel=\"alternate\"" },
    { "do": "header.set", "name": "x-robots-tag", "value": "noai", "when": { "status": [200], "type": ["text/html"] } }
  ],
  "report": true
}
```

| Step            | Phase    | Carries                             | Does                                                                                                   |
| --------------- | -------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `header.set`    | both     | `name`, `value`                     | Replaces every value of the header with one                                                            |
| `header.append` | both     | `name`, `value`                     | Adds a value beside any it has                                                                         |
| `header.remove` | both     | `name`                              | Removes the header                                                                                     |
| `cookie.remove` | request  | `name`                              | Removes the cookie from `Cookie`, and `Cookie` once empty                                              |
| `query.remove`  | request  | `name`                              | Removes every value of the query parameter                                                             |
| `relay`         | request  | `to`, `budgetMs`, `onFail`, `carry` | Sends the request to DNA's [relay](#relay) in place of the origin. The last request step               |
| `relay`         | response | `to`, `budgetMs`, `onFail`, `carry` | Sends the origin's answer to DNA and serves [what comes back](#response-relay). Needs `relay-response` |
| `html.insert`   | response | `at`, `tag`, `attrs` or `json`      | Adds one tag from the closed list at an anchor. Needs `edit-html`                                      |

`query.remove` matches a parameter by its decoded name and leaves every
other byte of the query as the visitor sent it.

The three header steps mean what the Gateway API
[header modifier](https://gateway-api.sigs.k8s.io/guides/http-header-modifier/)'s
`set`, `add` and `remove` mean. `query.remove` means what Envoy's
`ext_authz` `query_parameters_to_remove` means.

Run request steps in order on the request the origin gets, after you
strip our credentials. Run response steps in order on the origin's
response, before you add anything of your own. A response step with
`when` runs only when every part holds: `status` lists the statuses,
`type` the media types, lowercase and without parameters. An empty
`when` always holds. A `101` response passes untouched, its steps
`skipped`.

**A step you cannot read.** Skip a step that is not exactly as this
section says, run the ones around it, and report it `unsupported`: a later
contract may add steps and fields. That covers an unknown step or field, a
header or cookie name that is not 1 to 256 token characters (header names
lowercase), a query name that is not 1 to 256 printable ASCII characters,
a value over 4,096 characters or outside printable ASCII and tab, a `when`
with an empty list, more than 16 statuses or 8 types, a status outside 100
to 599, and a protected name. Ignore a field of the plan itself this
section does not name.

**A plan you cannot read.** Refuse the whole plan when it is not an
object, a phase is not a list of at most 32 objects, a request step
follows a relay, `report` or `standing` is not a boolean, or it is over
16,384 bytes as JSON. Answer it as a decision call that failed, under the
site's fail mode, with the decision's `payment` headers and `setCookies`.

**Protected names.** A step never names:

- on either phase: `connection`, `content-length`, `host`, `keep-alive`,
  `proxy-authenticate`, `proxy-authorization`, `proxy-connection`, `te`,
  `trailer`, `transfer-encoding`, `upgrade`, `content-encoding`;
- on the request: `authorization`, `cookie`, `content-digest`,
  `content-type`, `mcp-method`, `mcp-name`, our credential headers,
  every header [never forwarded](#forwarding-everything), the headers
  that tell the origin who the visitor is, where the request came from or
  what it asks for (`origin`, `referer`, `forwarded`, `true-client-ip`, `x-real-ip`, `x-original-url`,
  `x-rewrite-url`, `x-http-method`, `x-http-method-override`,
  `x-method-override`), and any name starting `cf-`, `sec-`, `x-forwarded-`,
  `x-middleware-` or `x-vercel-`;
- on the response: `content-security-policy`,
  `content-security-policy-report-only`, `cross-origin-embedder-policy`,
  `cross-origin-opener-policy`, `cross-origin-resource-policy`,
  `permissions-policy`, `referrer-policy`, `set-cookie`,
  `strict-transport-security`, `x-content-type-options`,
  `x-frame-options`, `x-d3-edge`, `clear-site-data`,
  `content-disposition`, `content-type`, `location`, `nel`, `refresh`,
  `report-to`, `reporting-endpoints`, and any `access-control-*`.

A cookie or query step never names a cookie or parameter of ours.

**`link` values.** A header step on `link` never gives a link the
relation `stylesheet`, `import`, `canonical`, `preload` or
`modulepreload`, by `rel` or `rel*`, in any case: those are what the
[`link` tag](#page-edits) may not add either. Any other relation, such as
the `alternate` above, is a hint.

`x-robots-tag` is not protected: DNA may set it to tell crawlers how to
use a page, as the example above does. A `meta` tag naming a crawler is
refused instead, so that is the one way in.

**Only a link.** A platform that adds headers without seeing the origin's answer, such as Vercel middleware, can still
add a `link`. Its build lists `append-link` in place of `edit-headers`, and runs a response `header.append` on `link`
that has no `when`. Every other response step stays `unsupported`.

**`must`.** A step marked `"must": true` that your build cannot read or
run answers `502` with `{ "error": "step_unavailable" }` and
`x-d3-edge: fail-closed`, with the decision's `payment` headers and
`setCookies`. Do not call the origin when you can tell before it. Read any
`must` but an absent or `false` one as true. A relay has no `must`: its
`onFail` says the same. A build that never sees the origin's response,
such as Vercel middleware, cannot run any other response step.

**`report`.** With `"report": true`, send each step's outcome as `steps`
on the [outcome report](#outcome-reports-optional): `{ "phase", "index",
"outcome" }`, where `outcome` is `applied`, `skipped` for a `when` that
failed or a step that never ran, `failed` for a relay that was not
served, or `unsupported`. A `502` for a `must` step reports every step
too.

### Page edits

`html.insert` adds one tag to a page as it streams. Like a response relay,
it runs only on the origin's whole answer: not to a `HEAD`, not a `204`,
`205`, `206` or `304`, without `Content-Range`, and without `no-transform`
in `Cache-Control`. Run it only on a body your platform hands you decoded,
or one sent without a `Content-Encoding`. After an edit, drop
`Content-Length`, `ETag`, `Content-Digest`, `Repr-Digest` and
`Content-MD5`. A step that does not fit an answer is `skipped`. Whether it
fits is read from the headers the answer came with, so an earlier header
step never changes it.

It runs on `text/html`, with `at` one of `head-start`, `head-end`,
`body-start` or `body-end`. The tags it may add, with every value escaped:

| `tag`    | May carry                                      | Must hold                                                                                                                   |
| -------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `script` | `src`, `async`, `defer`, `type`, `crossorigin` | `src` under `/.well-known/d3/`, a path with no `..`, `%2e`, `%2f` or `%5c`; `type` only `module`; `async` and `defer` empty |
| `link`   | `rel`, `href`, `type`, `title`, `hreflang`     | `href` a site path or an `https` URL; `rel` never `stylesheet`, `import`, `canonical`, `preload` or `modulepreload`         |
| `meta`   | `name` or `property`, `content`                | exactly one of `name` and `property`; `name` never `http-equiv`, `refresh`, `referrer`, `robots` or one holding `bot`       |
| `json`   | `json`                                         | any JSON up to 8 KB, written as `<script type="application/ld+json">` with `<`, `>` and `&` escaped                         |

Write a `src` or `href` that is a path with the visitor's scheme and host:
a page's `<base>` would point the bare path at another host.

Read the page as HTML, not as text: a tag inside a comment, a script, a style, a title or a textarea is no anchor. A
chunk may end anywhere, inside a tag too. Write attributes in the order the table lists them. The cases in
`packages/protocol/src/vectors/html-insert.json` pin all of this.

An `html.insert` is `applied` once queued: a page without its anchor gets
nothing, and `must` cannot tell.

### Response relay

A `relay` step in the response phase sends the origin's answer to DNA and
serves what comes back: an edited API description, a Markdown copy of a
page, or a page in place of a `404`. The edit lives at DNA, so a new kind
of edit needs no new adapter. It needs the `relay-response` mechanism.

```http
POST /v1/relay HTTP/1.1
Authorization: Bearer <adapter key>
Content-Type: application/json
X-D3-Relay-Service: edit
X-D3-Origin-Status: 200
X-D3-Method: GET
X-D3-Host: www.example.com
X-D3-Uri: /openapi.json

<the origin's body>
```

- **What goes.** The answer's body, its `Content-Type`, and its status as
  `X-D3-Origin-Status`. The other headers are those of a
  [relay](#relay), without the visitor's `Content-*`, which described
  another body. Always a `POST`; `X-D3-Method` is the visitor's.
- **What fits.** The answers a [page edit](#page-edits) fits, of any
  type and status. Use `when` to choose. A body past 4 MiB is not sent,
  and the step is `failed`.
- **A private answer stays.** Do not send an answer to a request that
  carried `Authorization`, nor one that sets a cookie or says `private` or
  `no-store` in `Cache-Control`, unless both `carry` locks are open. The
  step is then `skipped`.
- **What you serve.** Only an answer marked `X-D3-Relay: served`: its
  status, body and `Content-Type`, on the origin's own headers. Let DNA's
  other headers replace the origin's, except a
  [protected name](#the-plan) or a forbidden `link`, so the site's
  security headers and cookies stay its own.
- **When it fails.** Serve the origin's answer, byte for byte, or `502`
  `step_unavailable` under `onFail: "error"`. A failure pauses the host's
  relays as any relay's does, and a paused one is `failed` without a call.

It reads the whole body before the visitor gets any of it, so never aim
one at an answer that streams.

### Standing steps

`standing` lists up to 8 entries, each a [`match`](#rules) and 1 to 16
response steps. Run them on every matching answer from the
origin: a passed decision, a request the draw skipped, a request that
failed open, and a failed relay that fell back to the origin. Never on a
[well-known page](#on-any-doubt-nothing-matches). They run before the
plan's response steps. A plan with `"standing": false` switches them off
for its request. They need the `standing` mechanism, and each step its
own. Skip one you cannot read, as in a plan, but refuse a profile whose
unreadable step is marked `must`: it would answer every page with a `502`.
A required step you can read but not run answers `502`
`step_unavailable`, as it would for a plan's.

## Outcome reports (optional)

An adapter that proxies the response — as opposed to one that only
returns a verdict to a proxy — can report what the origin actually did,
after responding, without blocking anything:

```
POST https://edge-api.d3.com/v1/report
Authorization: Bearer <your adapter key>
```

Body: `requestId` (matching the decision), `ts` (epoch ms), `host`,
`path`, `method`, `mode` (the `x-d3-edge` value), and optionally
`status`, `originLatencyMs`, `contentType`, `contentLength`, and `steps`
when a [plan](#the-plan) asked for them, on every answer to that request,
a `502` included. `originLatencyMs` is the origin's round trip: a served
relay leaves it out. Failures are logged and
swallowed — a report never affects a response.

Adapters that cannot defer work past the response (Cloudflare Snippets,
config-only proxies) simply skip this. Enforcement does not depend on it.

## The forward-auth dialect

Most proxies ship a native hook for exactly this shape — Caddy
`forward_auth`, nginx `auth_request`, Traefik `ForwardAuth`, Envoy
`ext_authz` — where the proxy sends a side-request per request and reads
the status code. The endpoint speaks that dialect directly, which makes
those proxies config-file installs with no adapter code at all:

```
GET https://edge-api.d3.com/v1/forward-auth
x-d3-adapter-key: <your adapter key>
dna-adapter: <type>:<version>
```

The key rides in `x-d3-adapter-key`, never `Authorization` — proxies
forward the end user's own `Authorization` header, so the bearer slot is
taken. The route accepts any method: some hooks mirror the original
request's method onto the subrequest.

### Request

The original request rides in headers. The endpoint reads the first
complete convention of these two — only headers the proxy itself
overwrites, because the proxy also copies the client's own headers onto
the side-request, and a visitor-settable convention would let a visitor
describe a different request than the one they made:

| Convention      | Headers                                                     | Set by                        |
| --------------- | ----------------------------------------------------------- | ----------------------------- |
| `X-Forwarded-*` | `X-Forwarded-Method`, `X-Forwarded-Host`, `X-Forwarded-Uri` | Caddy, Traefik; nginx recipes |
| `X-Original-*`  | `X-Original-URL` (absolute) + `X-Original-Method`           | ingress-nginx convention      |

A recipe that builds the tuple by hand sets the `X-Forwarded-*` headers. Once
`X-Forwarded-Uri` arrives, the endpoint reads that convention alone: a tuple
missing its host or method is malformed, never completed from an `X-Original-*`
a visitor could have set. An `X-Forwarded-Uri` with a scheme
(`http://host/path`, or `http:/path`, which Go also accepts) is read by
its path and query, the page the proxy serves.

The client IP comes only from a recipe-pinned `x-d3-real-ip`; raw
`X-Forwarded-For` is client-spoofable and deliberately never read, and
`X-Real-IP` cannot be used — Cloudflare-fronted endpoints rewrite it to
the connecting IP, which is the enforcement point's own egress. The client's own headers — the signature set from [Which
headers to forward](#which-headers-to-forward) — arrive because the proxy
copies them onto the side-request; below revision 2, recipes must strip
`Cookie`, `Authorization`, `Proxy-Authorization`, and any inbound `x-d3-*`.
A recipe must set `dna-adapter` itself, overwriting any copy the visitor
sent.

The endpoint's own CDN owns every `cf-*` name on the side-request, so a
recipe sends the visitor's `CF-Connecting-IP` and `CF-Worker` as fields of
the pinned `x-d3-real-ip`:

```
x-d3-real-ip: <connecting address>; cf-connecting-ip=<value>; cf-worker=<value>
```

They ride that header, and no header of their own, because every recipe
since August 2026 sets `x-d3-real-ip` itself: a visitor can never add the
fields through an older recipe, which passes other `x-d3-*` names and a
visitor's `dna-adapter` straight through. The endpoint judges them as
[Behind Cloudflare](#behind-cloudflare) says, whatever build the call names,
and reads them so:

- an empty field is absent, because a proxy sets one from a header it did
  not receive;
- a repeated field, or one with no `=`, drops both, keeping the address;
- `cf-worker` listed in `x-d3-excluded-headers` counts as sent.

Repeated headers must reach the endpoint joined into one value, as Caddy
and nginx 1.23 or later join them. A proxy that passes only the first copy
and reads `cf_worker` as `CF-Worker` would let a sender's empty one hide
Cloudflare's.
`requestId` is generated server-side, and there are no outcome reports —
there is no adapter code to send one.

### Revision 2

Starting with `caddy:1.4.0`, the recipe adds `site-mcp=1` as **the first
field after the address** in `x-d3-real-ip` on eligible HTTPS sites.
Sampled pages send zero. DNA's own paths keep the signal even when a
sampling rule matches them. A zero or a missing field makes no claim.

Older recipes pass through arbitrary visitor headers and queries, and a
Cloudflare field can contain a semicolon. Never take the signal from
those values or the version alone.

With that signal and matching build and revision, DNA can serve the browser
check, payment link and discovery document through forward-auth. A 200
with `x-d3-edge: payment-stub` carries the whole answer, as for a pay stub.

A proxy declares its revision in `x-d3-adapter-set`, the header form of
[`adapterSet`](#declaring-what-you-can-do). Declare at most `2`: revision 3
rewrites bodies, which no forward-auth hook can. From `2` the endpoint:

- reads every header and cookie on the side-request but `Authorization`,
  `Proxy-Authorization`, the proxy's own headers (the tuple, `Via`,
  `X-Forwarded-For`), and those the endpoint's CDN adds (`cf-*`,
  `cdn-loop`, `x-real-ip`);
- drops on arrival the names the proxy lists, comma-separated, in
  `x-d3-excluded-headers` and `x-d3-excluded-cookies`, and reads them as
  withheld, as an [exclusion](#forwarding-everything) reads;
- reads a site cookie, or a header whose name reads like a credential, that
  arrives with an empty value as one whose value
  [stays at the site](#what-stays-at-the-site). A proxy that cannot match
  names by a word blanks a fixed list, and drops a cookie pair with no `=`;
- reads `d3pay-session` and `d3pay-person`, which the proxy sets from the
  `__Host-d3pay` and `__Host-d3person` cookies;
- answers a gate, below.

The proxy sets `x-d3-adapter-set`, both exclusion lists and both `d3pay-*`
headers itself, overwriting any copy the visitor sent. A
visitor's own exclusion list would mark a header withheld and skip the rule
condition that should hold it.

### Response

Below revision 2, the status code is the whole answer:

| Status | Meaning                                                                                                                                                                                                                  |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `200`  | Continue. `x-d3-edge: pass` — or `x-d3-edge: fail-open` plus an `x-d3-reason` when the endpoint fell back (see below).                                                                                                   |
| `403`  | Deny. The JSON block body from [What an adapter must do](#what-an-adapter-must-do), plus `x-d3-rule-id` / `x-d3-tier` headers — nginx discards a deny body; Caddy, Traefik, and Envoy return it to the visitor verbatim. |

Nothing else is ever returned on purpose. In particular, **a dead,
revoked, or missing adapter key answers `200` with `x-d3-edge:
fail-open`, never `401`** — a proxy can't tell "block this bot" from
"your key expired," and an auth error would deny every visitor on the
site. The same applies to a malformed subrequest (`x-d3-reason:
malformed-tuple`): misconfiguration fails open, loudly, on our side.
Fail-open moves server-side in this dialect; the proxy-side recipe still
needs its own fail-open for the case where the endpoint is unreachable
(each recipe documents its pattern).

### Paid routes from revision 2

Below revision 2 the endpoint evaluates no gate: a priced route reached
through forward-auth is answered `200` or `403` like any other, never
paywalled and never charged.

From revision 2 it answers a gate as the JSON dialect's
[payment instruction](#the-answer) would, already rendered. The proxy
returns it whole, status, body and headers:

| Answer                                 | The proxy                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `402`, `x-d3-edge: payment-required`   | Returns it: a price, or the browser check                                                                                                                                                                                                                                                      |
| `3xx`, `x-d3-edge: payment-redirect`   | Returns it, with no body                                                                                                                                                                                                                                                                       |
| `200`, `x-d3-edge: payment-stub`       | Returns it in place of the page, and never calls the origin                                                                                                                                                                                                                                    |
| `502`, `x-d3-edge: fail-closed`        | Returns it: a payment could not be taken                                                                                                                                                                                                                                                       |
| `403`, `x-d3-edge: block`, HTML        | Returns it: a block rule's browser check, which lets the visitor through once it passes                                                                                                                                                                                                        |
| `200`, `x-d3-edge: pass`, with headers | Calls the origin, then puts the answer's headers on the origin's response, as in [Passing clean, returning rich](#passing-clean-returning-rich). An answer's `Cache-Control: no-store` replaces the origin's, and no other value from it does; a paid page without it is narrowed to `private` |

A gate answer carries each of its cookies as a `Set-Cookie` of its own.
A `200` pass carries its first cookie in `Set-Cookie` and each further one
in `x-d3-set-cookie-1` and `x-d3-set-cookie-2`, because a proxy that copies
one header by name joins repeated values into one line. The proxy appends
each to the origin's response as a `Set-Cookie`, and sends none of them to
the origin.

[Failing closed](#failing-closed-exactly-here) and the
[budget](#the-budget) apply as written: a request presenting a payment
gets the longer timeout, and never falls open. Declare `2` only if your
recipe does all of this and keeps DNA's credentials from the origin.

A visitor can send `x-d3-adapter-set: 2` through a recipe that doesn't
set it, and that recipe reads any `2xx` as allow. So on this dialect no
answer that refuses the page is a `2xx`: a block rule's check, a `200`
on the JSON dialect, comes here as a `403`. The one other `2xx`,
`payment-stub`, only replaces a page that would otherwise be served
free.

### Relay by decision

When a decision relays, a build whose record lists `relay` gets an answer
that names the service in `x-d3-relay-to`. The status is what a build that
cannot relay does, as for any [step it cannot run](#relay):

| Answer                                                                               | When                         | A build that cannot relay | A relay that fails                                                           |
| ------------------------------------------------------------------------------------ | ---------------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| `200`, `x-d3-edge: pass`, `x-d3-relay-to`, no body                                   | `onFail` `origin`, or absent | Serves the origin         | The origin under `x-d3-relay-fallback: origin`, or `502` `relay_unavailable` |
| `502`, `x-d3-edge: fail-closed`, `x-d3-relay-to`, `{ "error": "relay_unavailable" }` | `onFail: "error"`            | Returns the `502`         | `502` `relay_unavailable`                                                    |

`x-d3-relay-fallback: origin` comes only with the `200`, on a `GET` or
`HEAD`. Both answers carry the decision's `payment` headers and
numbered cookies, as a pass does, and each `502` the proxy gives for the
relay puts them on, as it would on the origin's answer.
`forwardAuthRelayAnswer` in `packages/protocol` builds each answer. Any
other build gets the same answer without `x-d3-relay-to`, so the header is
additive.

The proxy then sends the request to [`/v1/relay`](#relay), as an SDK does,
and serves the answer only when it carries `X-D3-Relay: served`, with
`x-d3-edge: relay` and what the `200` pass would put on the origin's
response: its payment headers and cookies. A failed relay that may fall
back serves the origin with `x-d3-edge: fail-open`.

On the relay call, a proxy that cannot drop a listed name sends the site's
list in `x-d3-excluded-headers`, and the endpoint drops those names on
arrival, as on the [revision 2](#revision-2) side-request. The budget is
the proxy's own: the answer carries none.

`DNA_RELAY=false` makes the proxy ignore `x-d3-relay-to` and follow the
status.

### Response headers by slot

A build whose record lists `response-header-slots` gets a [plan](#the-plan)'s response header steps as headers on a `200`
pass or relay answer. A proxy's config names every header it reads, so there is a fixed number: two of each kind,
`N` being `1` or `2`.

| Header                | Holds                                                            |
| --------------------- | ---------------------------------------------------------------- |
| `x-d3-append-N-name`  | The header to add a value to, beside any the origin sent         |
| `x-d3-append-N-value` | The value                                                        |
| `x-d3-set-N-name`     | The header to replace                                            |
| `x-d3-set-N-value`    | The value                                                        |
| `x-d3-remove-N-name`  | The header to remove                                             |
| the same, `-when`     | `html-200`, or absent. The step runs only on a `200` `text/html` |

Removes run first, then sets, then appends, so a slot never undoes another kind's. Never run a slot whose name is
[protected](#the-plan) or holds a `*`, which a proxy may read as a wildcard, and add `x-d3-edge` after them. Run them on the origin's answer only: not on an answer of DNA's own, and not on a
relayed one. An empty name is an empty slot. `forwardAuthResponseSlots` in `packages/protocol` builds the headers, so
that this order ends where the plan's does; a required step that does not fit is the endpoint's to answer, since a proxy cannot.

### Request headers by slot

A build whose record lists `request-header-slots` gets request header steps the same way, on a `200` pass:
`x-d3-request-set-N-name` and `x-d3-request-set-N-value` replace a header, and `x-d3-request-remove-N-name` drops one.
Removes run first. There is no condition. Run them on what the origin gets, after you strip DNA's credentials, and
never on a [protected](#the-plan) name. A config cannot add a value beside the visitor's, or edit a cookie or the
query, so those steps never come. `forwardAuthRequestSlots` builds the headers.

### A link on forward-auth

A build that lists `append-link` and not `response-header-slots` gets `x-d3-append-link` alone: one `link` value to add to every
answer from the origin.

### The body is usually unattested

The side-request is body-less on most proxies, so a `content-digest` on
a signed `POST`/`PUT` is the client's claim, checked by nobody. The
signature still proves the signer, but not the message: those verdicts
are capped at `claimed` with reason `body-unattested` instead of
`proven`. `GET`/`HEAD` — nearly all agent traffic — are unaffected.
Proxies that can forward the raw body (Traefik `forwardBody`, Envoy
`with_request_body`) escape the cap: the endpoint hashes what it
receives and verifies fully.

## Writing a new adapter

The shortest correct implementation in this repo is
[`cloudflare-snippet/src/snippet.ts`](./cloudflare-snippet/src/snippet.ts)
— all of the above over the helpers in
`packages/protocol`. Read it as the reference, then port. The pasted
`snippet.js` beside it is that source bundled into one self-contained
file, so read the source rather than the artifact. If you build one for a platform we
don't cover, we'd like to hear about it:
[dna@d3.com](mailto:dna@d3.com).
