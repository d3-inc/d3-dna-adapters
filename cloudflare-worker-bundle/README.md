# D3 Edge worker, bundled

The [worker template](../cloudflare-worker), prebuilt: the
[Cloudflare adapter](../packages/cloudflare-adapter) bundled into one ES
module, [`worker.js`](./worker.js), so it uploads without npm or a build. It is for an install that uploads a
Worker script instead of deploying a repo, such as an AI agent working through
Cloudflare's API. It runs the same code as the [worker
template](../cloudflare-worker), which installs the adapter from npm, and reads
the same variables.

The file holds no key. It reads your org's key from a secret named
`DNA_API_KEY`.

## Install

1. Upload [`worker.js`](./worker.js) as the Worker's only module, named
   `worker.js`, with compatibility date `2025-06-01` and no compatibility flags.
   Turn the `workers.dev` URL off: unrouted, the Worker would proxy any request
   it is sent.
2. Set the secret `DNA_API_KEY`. Create the key at
   [dashboard.d3.com/keys](https://dashboard.d3.com/keys).
3. Add a route on your zone, like `www.example.com/*`. Your DNS record stays as
   it is, and allowed traffic flows on to your site.

The secret is the only setting it needs. With no variables set it runs as the
worker template deploys: the adapter's 5000 ms budget for the decision call,
failing open.

Check it's live with `curl -sI https://www.example.com/`. The `x-d3-edge`
header says what the Worker did:

| Value       | Meaning                                                    |
| ----------- | ---------------------------------------------------------- |
| `pass`      | DNA decided, and the request went on to your site.         |
| `disabled`  | DNA is off: no `DNA_API_KEY`, or `DNA_ENABLED` is `false`. |
| `fail-open` | DNA refused the key or did not answer within the budget.   |
| `unsampled` | `DNA_SAMPLE_RATE` left this request out, so no decision.   |

A header alone shows the route works. Only `pass` (or a `403` with `block`)
shows DNA is deciding, and only off `/.well-known/acme-challenge/`: that path
always passes without a decision, so certificate renewals never break.

## Without the secret

The Worker passes site traffic through and never calls DNA, unless
`DNA_ENDPOINT` is set. These responses carry `x-d3-edge: disabled`. The worker
template does the same, so a Worker uploaded before its secret is set serves
your site as before.

Without a `POLICY_WORKER` service binding, the Worker reserves the
[same-site MCP path](../packages/cloudflare-adapter#same-site-mcp)
`/.well-known/d3/mcp` even without a secret. It returns `404` until the
Worker has a key and the policy endpoint supports the relay.

With `POLICY_WORKER`, the existing routing applies and requests to this
path can reach the origin.

## Configuration

| Variable                 | Kind   | Default                               | What it does                                                                                    |
| ------------------------ | ------ | ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `DNA_API_KEY`            | secret | none                                  | Your org's key, the bearer for the decision call. Unset means off.                              |
| `DNA_ENABLED`            | text   | on                                    | `false` turns DNA off without removing the key.                                                 |
| `DNA_FAIL_MODE`          | text   | `open`                                | `open` passes traffic when the call fails. `closed` blocks.                                     |
| `DNA_TIMEOUT_MS`         | text   | `5000`                                | Budget for the decision call, in milliseconds.                                                  |
| `DNA_PAYMENT_TIMEOUT_MS` | text   | `15000`                               | Budget for a request presenting a payment.                                                      |
| `DNA_SAMPLE_RATE`        | text   | `1`                                   | Share of requests sent for a decision, as 1/n.                                                  |
| `DNA_EXCLUDE_HEADERS`    | text   | none                                  | Comma-separated header names DNA is never sent.                                                 |
| `DNA_EXCLUDE_COOKIES`    | text   | none                                  | Comma-separated cookie names DNA is never sent.                                                 |
| `DNA_SEND_HEADERS`       | text   | none                                  | Headers that read like a credential whose value DNA always gets, not only when a rule needs it. |
| `DNA_SEND_COOKIES`       | text   | none                                  | Cookies whose value DNA always gets, not only when a rule needs it.                             |
| `DNA_SEND_BODY`          | text   | on                                    | `false` never sends DNA a request body, even where a rule asks for it.                          |
| `DNA_RELAY`              | text   | on                                    | `false` never sends DNA a request, or your site's answer, for DNA to answer or edit.            |
| `DNA_ENDPOINT`           | text   | `https://edge-api.d3.com/v1/decision` | Decision endpoint. Set it only if we give you another.                                          |
| `ORIGIN_URL`             | text   | none                                  | Send allowed traffic here instead of to what the zone routes to.                                |

The [configuration
reference](https://ai.d3.com/docs/sdks/cloudflare#configuration-reference)
describes each one in full.

## Working on it

`worker.js` is **generated and committed**. Upload it, don't edit it.

```
pnpm generate:worker    # rebuild and write
pnpm check:worker       # rebuild and fail on any difference
```

CI runs the check, so a committed file that no longer matches `src/`,
`packages/cloudflare-adapter` and `packages/protocol` fails the build.
[`worker.spec.ts`](./worker.spec.ts) loads the file in workerd as an upload
holds it.

Whoever installs the file writes all of it out, so the build keeps it small
and readable:

- It is not minified. Minified, the file is half the size, and nobody can
  review what runs in front of their site.
- It does not carry LogTape, which is 95 KB of the 150 KB a plain bundle comes
  to. [`src/console-logtape.ts`](./src/console-logtape.ts) stands in for the
  four functions the adapter uses, and
  [`src/console-logtape.spec.ts`](./src/console-logtape.spec.ts) holds it to
  the console lines LogTape writes. One difference: LogTape reads `{name}` in a
  message as a property to substitute, and the stand-in writes the message as
  it is.
- It exports the Worker alone. `withD3Edge` wraps a Worker this file does not
  have.

The generator refuses a bundle that reaches `node_modules`, one that still
imports a module, one that calls its logger in a way the stand-in does not
answer, and one over 128 KB.

The file names itself `cloudflare:<release>+bundle.<hash>` in `dna-adapter`,
for example `cloudflare:0.12.0+bundle.2f4a102ac6b9`. The hash changes with
every byte of the build, so a bundle made between releases is told apart from
the published adapter. Version order ignores the `+bundle` part, so DNA treats
the file as that release: never as a later one whose features it may lack.

The release is `WORKER_RELEASE` in
[`scripts/worker-bundle.ts`](../scripts/worker-bundle.ts). Raise it in the
change that prepares a release, and regenerate. Publishing a release tag it
does not match fails; a prerelease tag leaves it as it is.
