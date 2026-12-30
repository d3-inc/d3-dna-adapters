# DNA as a Caddy module

[DNA](https://ai.d3.com) enforcement built into Caddy as a handler, for a site
that can run a custom Caddy build. Each request is asked about with the JSON
dialect of [the decision protocol](../PROTOCOL.md#the-call), then served, blocked,
or answered with DNA's payment instructions.

Use [`caddy/`](../caddy) instead to keep stock Caddy: it needs no build, but
rides the forward-auth dialect and cannot hold a profile.

|                                        | `caddy/` (stock Caddy)    | `caddy-module/`  |
| -------------------------------------- | ------------------------- | ---------------- |
| Build                                  | none                      | `xcaddy`         |
| Dialect                                | forward-auth              | decision `POST`  |
| Body digest checked                    | no (`body-unattested`)    | yes, to 1 MiB    |
| Request body sent when DNA asks        | no                        | yes, to 1 MiB    |
| Cookie or key value sent when DNA asks | no                        | yes              |
| Profile: local blocks, sample rules    | no                        | yes              |
| Request headers, cookies, query edited | headers, two of each kind | yes              |
| Response headers changed by DNA        | two of each kind          | yes              |
| A tag added to a page by DNA           | no                        | yes              |
| Requests relayed to DNA                | when DNA's answer asks    | yes, by rule too |
| Same-site MCP relay                    | yes                       | not yet          |

## Requirements

Caddy 2.11.9 and Go 1.26, as `go.mod` pins them.

## Install

1. Build Caddy with the module:

   ```sh
   xcaddy build --with github.com/d3-inc/d3-dna-adapters/caddy-module
   ```

2. Add `dna` to each site you want covered. [`Caddyfile`](./Caddyfile) shows
   where. The directive runs before `redir`, `rewrite` and every handler that
   answers, and DNA judges the URL the visitor sent, not what a `rewrite` made
   of it.
3. Create an API key at [dashboard.d3.com/keys](https://dashboard.d3.com/keys)
   and set it as `DNA_API_KEY` in Caddy's environment.

## Options

| Option            | Default                               | Meaning                                                                                                             |
| ----------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `api_key`         | none                                  | The org's key. Set alone, it switches DNA on at the default endpoint                                                |
| `endpoint`        | `https://edge-api.d3.com/v1/decision` | Decision URL. `""` switches DNA off                                                                                 |
| `enabled`         | `true`                                | `false` switches DNA off and keeps the key                                                                          |
| `fail_mode`       | `open`                                | `closed` answers `403` when DNA cannot be reached, but see `sample_rate`                                            |
| `timeout`         | `5s`                                  | Budget for an ordinary request. Set, a profile or an `again` never moves it                                         |
| `payment_timeout` | `15s`                                 | Budget for a request presenting a payment. Set, a profile or an `again` never moves it                              |
| `sample_rate`     | `1`                                   | Share of requests sent, held to 1/n; one a minute per host is sent whatever the draw, and served if that call fails |
| `exclude_headers` | none                                  | Header names DNA is never sent, comma or space separated                                                            |
| `exclude_cookies` | none                                  | Cookie names DNA is never sent                                                                                      |
| `local_rules`     | `true`                                | `false` ignores a profile's block rules, so every request takes the call                                            |
| `send_body`       | `true`                                | `false` sends no request body with a decision call. A relay still sends it: set `relay false` too                   |
| `send_headers`    | none                                  | Header names whose value DNA is sent on every call, though it would stay at your site                               |
| `send_cookies`    | none                                  | Cookie names whose value DNA is sent on every call                                                                  |
| `relay`           | `true`                                | `false` sends no request to DNA in place of your site                                                               |
| `relay_carry`     | `false`                               | `true` lets a [relay](#requests-dna-answers) that asks for it carry the visitor's own login and cookies             |

With DNA off the module still takes DNA's headers, cookies and URL parameters
off each request before your site sees it.

Behind a load balancer or CDN, list it in Caddy's
[`trusted_proxies`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies)
server option. DNA is then sent the visitor's address, not the proxy's.

## Cookies and credentials

DNA is sent the names of your site's cookies, not their values. The same goes for
a header whose name reads like a credential, such as `x-api-key`.
[The protocol](../PROTOCOL.md#what-stays-at-the-site) lists the words that decide.

A value is sent only when something asks for it by name:

- You do, with `send_headers` or `send_cookies`.
- DNA does, in the profile your site holds or in its answer to a call.

`exclude_headers` and `exclude_cookies` win over both. `Authorization` is never
sent. Your site gets every header and cookie of its own unchanged.

## Request bodies

DNA is sent a request's body only where its profile names the path, or when its
answer to a call asks for it. Your site gets the whole body either way.

| The body                                                                    | DNA is told  |
| --------------------------------------------------------------------------- | ------------ |
| Is past 1 MiB                                                               | `too-large`  |
| Is not all here within 1 s, breaks off, is gRPC, or comes with an `Upgrade` | `unreadable` |
| Is kept back with `send_body false`                                         | `site`       |

DNA cannot check the digest of a body it is told is `too-large` or
`unreadable`, so it does not count the visitor's own `Content-Digest`.

## What DNA may change

An answer that lets a request in can carry [a plan](../PROTOCOL.md#the-plan):
steps for that one request.

| Step                                             | Runs on                                                            |
| ------------------------------------------------ | ------------------------------------------------------------------ |
| `header.set`, `header.append` or `header.remove` | Your site's answer, before it is sent                              |
| The same, `cookie.remove` and `query.remove`     | The request your site gets, after DNA's own credentials are off it |
| `html.insert`                                    | A page from your site, as it streams                               |

- A step never names a header that protects your site or its visitors, such as
  `content-security-policy`, `set-cookie`, `authorization` or
  `x-forwarded-for`.
- A page edit adds one `script`, `link`, `meta` or JSON-LD tag. The script can
  only be DNA's own, from your site's `/.well-known/d3/`.
- For a request with a page edit, the module asks your site for an uncompressed
  page, so that page reaches the visitor uncompressed. A page that arrives
  compressed anyway is left as it is.
- Behind a proxy that ends TLS, list it in `trusted_proxies`. The tag is
  otherwise written with an `http` address.
- When a step names a request header, a visitor's own copy spelled with
  underscores goes too, because PHP reads both as one.
- A plan can also send the request to DNA: see
  [below](#requests-dna-answers).
- A step this build cannot run is skipped. One DNA marks as required answers
  `502` instead.
- An error Caddy answers for your site gets the header steps too. What
  `handle_errors` writes afterwards wins.
- The module sends DNA no outcome reports, so it ignores a plan's `report`.

## Requests DNA answers

A profile rule or a plan can [relay](../PROTOCOL.md#relay) a request: DNA
answers it in place of your site, and the answer streams to the visitor. It
goes over HTTPS only, to `/v1/relay` beside `endpoint`.

- **What DNA gets.** The method, URL, headers and whole body, whatever
  `send_body` says. Your site's
  `Authorization` and cookies stay, as does a header whose name reads like a
  credential, except `mcp-session-id`, which is DNA's own there. They travel
  only when DNA asks and you set `relay_carry true`.
- **When a relay fails.** A `GET` or `HEAD` gets your page. Any other method
  has already sent its body, so it gets a `502`. DNA can ask for the `502`
  always. The host's relay rules are then skipped for a minute.
- **To turn it off.** Set `relay false`.

## What each answer looks like

| DNA answers                                            | The visitor gets                                     | `x-d3-edge`                              |
| ------------------------------------------------------ | ---------------------------------------------------- | ---------------------------------------- |
| Let in                                                 | Your page                                            | `pass`                                   |
| Block                                                  | `403` with a JSON body                               | `block`                                  |
| A profile block rule, held locally                     | `403` with a JSON body, with no call                 | `local-block`                            |
| A relay, by a profile rule or a plan                   | DNA's own answer, in place of your page              | `relay`                                  |
| A relay that failed                                    | Your page, or `502 {"error":"relay_unavailable"}`    | `fail-open`, `fail-closed`               |
| A price or a human check                               | DNA's `402`, redirect or stub, in place of your page | `payment-required`, `-redirect`, `-stub` |
| Paid                                                   | Your page, with the receipt and DNA's cookies added  | `pass`                                   |
| Nothing: DNA could not be reached                      | Your page, or `403` with `fail_mode closed`          | `fail-open`, `fail-closed`               |
| Nothing: the call a minute a sampled site makes failed | Your page, even with `fail_mode closed`              | `fail-open`                              |
| Nothing: the same call, on a path a block rule holds   | The rule's `403`                                     | `local-block`                            |
| Let in, with a required step the module cannot run     | `502 {"error":"step_unavailable"}`                   | `fail-closed`                            |
| Nothing: a paying request, DNA down                    | `502 {"error":"payment_unavailable"}`                | `fail-closed`                            |
| Nothing: drawn out of the sample                       | Your page                                            | `unsampled`                              |

## Revision

The module sends `adapterSet: 2` and names itself `caddy-module:0.5.0` in
`dna-adapter`. Revision 3, which lifts an MCP call's payment from its body and
answers in JSON-RPC, is not in this build, so an **MCP server** rule answers as
an **API** rule does.

## Tests

```sh
docker run --rm -v "$PWD:/src" -w /src/caddy-module caddy:2-builder go test ./...
```

The tests read the shared cases in
[`packages/protocol/src/vectors`](../packages/protocol/src/vectors), so they run
from a checkout of this repository.
