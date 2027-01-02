# D3 Edge adapters

Install adapters and copy-paste recipes for [D3 Edge](https://ai.d3.com)
bot-auth enforcement. Each directory is self-contained, with its own
README covering install, configuration, and behavior.

Every adapter does the same job in front of your site: extract request
metadata, ask your D3 Edge policy endpoint for a decision, then pass the
request through or answer `403` — failing open if the call errors or
times out, so an outage on our side never takes your site down.

| Directory                                                 | What it is                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [`cloudflare-snippet/`](./cloudflare-snippet)             | A single pasted file for Cloudflare zones — no Worker deploy (paid plans). Traffic sampling built in, reporting its rate to D3 |
| [`cloudflare-worker/`](./cloudflare-worker)               | Standalone Worker template fronting a site hosted outside Cloudflare                                                           |
| [`cloudflare-worker-bundle/`](./cloudflare-worker-bundle) | The worker template, prebuilt into one file, for an install that uploads a script instead of deploying a repo                  |
| [`caddy/`](./caddy)                                       | One importable file for stock Caddy 2.11.7+: no plugin, no build                                                               |
| [`caddy-module/`](./caddy-module)                         | A Caddy handler built in with `xcaddy`: the full decision call, the profile, and local blocks                                  |
| [`openresty/`](./openresty)                               | Two includes for OpenResty: every rule, any header or cookie, MCP calls charged per call                                       |
| [`wordpress/`](./wordpress)                               | A WordPress plugin: every rule, MCP calls charged per call, ahead of caching plugins that run in PHP                           |
| [`nginx-auth-request/`](./nginx-auth-request)             | Config-only recipe for stock nginx via `auth_request` — no Lua required                                                        |

All of them speak one contract, specified in
[`PROTOCOL.md`](./PROTOCOL.md): the decision payload, the response, the
`Content-Digest` rule, and the behavior — fail-open, timeout budget,
`403` shape — an adapter has to get right. Read it to write an adapter
for a platform we don't cover yet, or to see exactly what leaves your
infrastructure.

## What each adapter supports

The tables describe the adapters on `main`. The Cloudflare Worker column also covers
[`cloudflare-worker/`](./cloudflare-worker) and
[`cloudflare-worker-bundle/`](./cloudflare-worker-bundle), which install the same adapter.

### Rules, payments and reporting

| Capability                             | [Cloudflare Worker](./packages/cloudflare-adapter) | [Cloudflare Snippet](./cloudflare-snippet) | [Vercel](./packages/vercel-middleware) | [CloudFront](./packages/lambda-edge) | [OpenResty](./openresty) | [WordPress](./wordpress) | [Caddy module](./caddy-module) | [Caddy recipe](./caddy) | [nginx](./nginx-auth-request) |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------ | -------------------------------------- | ------------------------------------ | ------------------------ | ------------------------ | ------------------------------ | ----------------------- | ----------------------------- |
| Let in and block                       | Yes                                                | Yes                                        | Yes                                    | Yes                                  | Yes                      | Yes                      | Yes                            | Yes                     | Yes                           |
| Rules on headers and cookies           | Yes                                                | Yes                                        | Yes                                    | Yes (1)                              | Yes                      | Yes                      | Yes                            | Yes                     | No                            |
| Rules on the value of a cookie or key  | Yes                                                | If you list it                             | Yes (2)                                | If you list it (1)                   | Yes                      | Yes                      | Yes                            | No                      | No                            |
| Charge, require a human, browser check | Yes                                                | Yes                                        | Yes                                    | Yes (1)                              | Yes                      | Yes                      | Yes                            | Yes                     | No                            |
| Charge per MCP tool call               | Yes                                                | No                                         | Yes (2)                                | No                                   | Yes                      | Yes                      | No                             | No                      | No                            |
| DNA Pay MCP on your own domain         | Yes (3)                                            | No                                         | Yes (3)                                | No                                   | Yes                      | No                       | No                             | Yes                     | No                            |
| Check the body of a signed request     | Yes                                                | To 1 MB                                    | Yes                                    | To 40 KB (1)                         | Yes                      | Yes                      | To 1 MiB                       | No                      | No                            |
| Sampling                               | Yes                                                | Yes                                        | Yes                                    | Yes                                  | Yes                      | Yes                      | Yes                            | Yes                     | Yes                           |
| Can fail closed                        | Yes                                                | Yes                                        | Yes                                    | Yes                                  | Yes                      | Yes                      | Yes                            | No                      | No                            |
| Report what the visitor received       | Yes                                                | No                                         | Yes                                    | No                                   | Yes                      | Yes (4)                  | No                             | No                      | No                            |

### What DNA can ask the adapter to do

DNA sends these instructions only to a build that can follow them.

| Instruction                            | [Cloudflare Worker](./packages/cloudflare-adapter) | [Cloudflare Snippet](./cloudflare-snippet) | [Vercel](./packages/vercel-middleware) | [CloudFront](./packages/lambda-edge) | [OpenResty](./openresty) | [WordPress](./wordpress) | [Caddy module](./caddy-module) | [Caddy recipe](./caddy) | [nginx](./nginx-auth-request) |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------ | -------------------------------------- | ------------------------------------ | ------------------------ | ------------------------ | ------------------------------ | ----------------------- | ----------------------------- |
| Block with no call to DNA              | Yes (3)                                            | No                                         | Yes (3)                                | No                                   | Yes                      | Yes                      | Yes                            | No                      | No                            |
| Take a sample rate from DNA            | Yes (3)                                            | No                                         | Yes (3)                                | No                                   | Yes                      | Yes                      | Yes                            | No                      | No                            |
| Send a request body a rule needs       | Yes (3)                                            | No                                         | Yes (3)                                | No                                   | Yes                      | Yes                      | Yes                            | No                      | No                            |
| Change the request your site gets      | Yes (3)                                            | Yes                                        | Yes (3)                                | Yes (8)                              | Yes                      | Yes                      | Yes                            | Headers only (6)        | No                            |
| Change response headers                | Yes (3)                                            | Yes                                        | A `Link` only (5)                      | Yes (1)                              | Yes                      | Yes                      | Yes                            | Up to six (6)           | A `Link` only                 |
| Serve an answer from DNA (relay)       | Yes (3)                                            | Yes                                        | Yes (3)                                | No                                   | Yes                      | Yes (7)                  | Yes                            | Yes                     | No                            |
| Change the page your site answers with | Yes (3)                                            | No                                         | No                                     | No                                   | Adds tags (9)            | Adds tags (9)            | Adds tags (9)                  | No                      | No                            |

Notes on the numbered cells:

1. **CloudFront** needs both of its functions attached, with `viewerResponse: true`, and checks a body only if
   the viewer-request trigger includes it. The package is not on npm yet.
2. **Vercel** charges per tool call on a route wrapped in `withD3Mcp`, not in the middleware. That route follows none
   of the instructions in the second table. For a rule on a cookie's or key's value, list the name there.
3. **On npm** this needs 0.15.0 or later. While that is a prerelease, install the package's `next` tag.
4. **WordPress** reports on PHP-FPM and LiteSpeed, not on Apache's `mod_php`.
5. **Vercel** needs 0.16.0 or later for this. Middleware never sees your site's answer, so the link goes on every status
   and type.
6. **The Caddy recipe** adds, replaces and removes up to two response headers each, and sets and removes up to two
   request headers each.
7. **WordPress** can't relay a file upload, because PHP has already taken the body apart. It goes to your
   site instead, or gets a `502` where DNA says nothing else may answer.
8. **CloudFront** passes a header DNA adds to your site only if the behavior's cache policy or origin request policy
   forwards it, and asks your site nothing on a cache hit.
9. **OpenResty, WordPress and the Caddy module** add a script DNA serves, a link, a `meta` tag or structured data to
   the head or body. They can't change or remove what is there.

What the other cells mean for your site:

- **nginx serves a priced page free**, because `auth_request` keeps only the answer's status. Rules there see a fixed
  list of headers and no cookies. If you charge or require a human, use [OpenResty](./openresty).
- **Without a charge per tool call**, an MCP server rule charges for each request, as an API rule does. nginx
  charges for neither.
- **Cookie and key values stay at your site by default**: DNA gets only the names of your site's cookies and of headers
  that read like a credential ([what stays at the site](./PROTOCOL.md#what-stays-at-the-site)). "Yes" means DNA asks
  for the one value a rule compares. "If you list it" means you name it in the adapter's settings first. "No" means a
  rule can check at most that it exists.
- **Without the body check**, a signed `POST` or `PUT` is not verified in full. `GET` and `HEAD` are unaffected.
- **Without failing closed**, pages are served when DNA can't be reached. A request that presents a payment never
  gets the page free, on any adapter that charges.

Charging is [D3 Pay](./PROTOCOL.md#paid-routes), the optional half of the contract: a site prices a route, and the
adapter answers `402` until the visitor's agent presents a credential.

## npm packages

The npm SDKs live in [`packages/`](./packages), beside the recipes:

| Package                                                | npm                                                                                                    | What it is                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| [`cloudflare-adapter/`](./packages/cloudflare-adapter) | [`@d3-inc/d3-dna-cloudflare-adapter`](https://www.npmjs.com/package/@d3-inc/d3-dna-cloudflare-adapter) | Wrap an existing Worker, or deploy it standalone                               |
| [`vercel-middleware/`](./packages/vercel-middleware)   | [`@d3-inc/d3-dna-vercel-middleware`](https://www.npmjs.com/package/@d3-inc/d3-dna-vercel-middleware)   | Vercel Routing Middleware                                                      |
| [`protocol/`](./packages/protocol)                     | [`@d3-inc/d3-dna-protocol`](https://www.npmjs.com/package/@d3-inc/d3-dna-protocol)                     | The payload, decision and report types both SDKs build on                      |
| [`cli/`](./packages/cli)                               | [`@d3-inc/dna`](https://www.npmjs.com/package/@d3-inc/dna)                                             | `npx @d3-inc/dna check <domain>`: a site's agent readiness score, as a CI gate |

The SDKs took these names at 0.10.0. Earlier versions are
`@d3-inc/d3-edge-cloudflare-adapter` and `@d3-inc/d3-edge-vercel-middleware`, which
get no new versions.

Full documentation: [ai.d3.com/docs](https://ai.d3.com/docs). Questions:
[dna@d3.com](mailto:dna@d3.com).

## Tests

```sh
pnpm install
pnpm test
```

`pnpm test` runs the recipes' tests and each package's suite. CI also runs
`pnpm check:snippet`, `pnpm check:worker`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and
`pnpm build`.

## Releases

CI publishes every package at one version from a tag on `main`, with npm
provenance naming this repo and `publish.yml`:

- `vX.Y.Z-next.N` publishes a prerelease to `next`, which only
  `npm i <package>@next` installs.
- `vX.Y.Z` publishes to `latest`.
- A fix for an older line is tagged on a `release/X.Y` branch and publishes
  under `release-X.Y`.

The WordPress plugin has its own version: `wordpress-vX.Y.Z` on `main` runs its
suite and attaches `d3-dna.zip` to a GitHub Release
(`release-wordpress.yml`), once a reviewer approves. The tag must match the
plugin's `Version` header and the `dna-adapter` version it sends.

A release that does something new for DNA adds its build to
[`proven-mechanisms.json`](./proven-mechanisms.json) before it is tagged: each
mechanism it does, and the tests that fail if it stops. DNA serves a build only
what that file proves, and CI fails a cited test that is missing or skipped, a
build proving less than the one before it, or an entry a release already holds.

The same change updates [What each adapter supports](#what-each-adapter-supports).

Each run waits for a reviewer other than the person who tagged it. Each name's
first version is published by hand from that tag's CI tarballs, because npm
attaches a trusted publisher only to a package that already exists: 0.10.0 for
the SDKs and protocol, and the first release that carries `@d3-inc/dna` for the
CLI. Provenance starts at the version after it.

## License

Apache-2.0
