# DNA adapter for Amazon CloudFront (Lambda@Edge)

Two Lambda@Edge functions that put DNA in front of a CloudFront distribution without a DNS change. The
viewer-request function asks DNA for a decision and passes the request on or answers `403`. The viewer-response
function puts what DNA wants on a passed response: a receipt, our cookies and the `x-d3-edge` tag.

This package is not published. It was built to test the install on a real distribution.

```mermaid
sequenceDiagram
    Visitor->>CloudFront: request
    CloudFront->>Viewer request: event, before the cache is read
    Viewer request->>DNA: POST /v1/decision (500 ms budget)
    DNA-->>Viewer request: pass or block
    alt block, or a payment answer
        Viewer request-->>Visitor: 403 or the answer, up to 40 KB
    else pass, or the call failed
        Viewer request-->>CloudFront: the request, our credentials removed, a sealed header for the response
        CloudFront-->>Viewer response: the response, from cache or the origin
        Viewer response-->>Visitor: the response, with DNA's headers and cookies
    end
```

## Use

Lambda@Edge gives a function no environment variables, so the settings are part of the bundle.

```js
// viewer-request, an ES module so the warm-up can be awaited at load
import { createViewerRequestHandler, warmUp } from '@d3-inc/d3-dna-lambda-edge';

const config = { apiKey: '<your adapter key>', viewerResponse: true };
export const handler = createViewerRequestHandler(config);
await warmUp(config);
```

```js
// viewer-response
import { createViewerResponseHandler } from '@d3-inc/d3-dna-lambda-edge';

export const handler = createViewerResponseHandler({ apiKey: '<the same adapter key>' });
```

Bundle each into one file, create the functions in US East (N. Virginia) on `nodejs22.x`, publish a version of
each, and attach the versions to a cache behavior as the viewer-request and viewer-response triggers. The
function's role must trust both `lambda.amazonaws.com` and `edgelambda.amazonaws.com`.

Set `viewerResponse: true` only when the viewer-response function, with the same key, is on every cache behavior the
viewer-request function is on. The adapter then declares a protocol revision, which promises that our cookies reach
the visitor on a passed response. Set without the second function, a pass loses its receipt, session and visitor id.
Without the second function leave it out: pass, block and payment answers still work.

Set the viewer-request function's timeout to 30 seconds. Lambda's default is 3 seconds, which is shorter than the
budget of a request presenting a payment. On a test distribution CloudFront accepted 30 seconds on a viewer
trigger, and a run of 10 seconds returned its own answer. Whatever the timeout, the adapter ends its call half a
second before the run would end, so the visitor gets the adapter's answer and not CloudFront's `503`.

| Setting                            | Default        | Meaning                                                                                                             |
| ---------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                           | none           | The org's adapter key. Without one DNA is off                                                                       |
| `endpoint`                         | DNA production | The decision URL. Empty turns DNA off                                                                               |
| `enabled`                          | `true`         | `false` turns DNA off with the key in place                                                                         |
| `timeoutMs`                        | `500`          | Budget for the decision call                                                                                        |
| `paymentTimeoutMs`                 | `15000`        | Budget for a request presenting a payment                                                                           |
| `failMode`                         | `open`         | `closed` answers `403` when the decision call fails                                                                 |
| `sampleRate`                       | `1`            | Share of requests sent for a decision                                                                               |
| `debugLogRawPayload`               | `false`        | Sends every header but the credentials, for DNA's own log                                                           |
| `viewerResponse`                   | `false`        | The viewer-response function is attached too, with the same key                                                     |
| `excludeHeaders`, `excludeCookies` | none           | Names whose value never leaves the site. DNA is told the names                                                      |
| `sendHeaders`, `sendCookies`       | none           | Names whose value DNA always gets. A cookie, or a header that reads like a credential, otherwise goes by name alone |

## The connection to DNA

The adapter keeps its connection to DNA between runs, for up to 50 seconds idle. Node's own `fetch` closes one after
4 seconds, and a new TLS handshake at 128 MB takes most of the 500 ms budget. If a kept connection turns out to be
closed, the call is sent once more on a new one. A request presenting a payment never takes that path, because its
call may settle a payment and must be sent once.

## How DNA's headers reach the response

The viewer-request function leaves them on the request, in `x-dna-carry`, and the viewer-response function puts them
on the response. The value is encrypted with a key both derive from the adapter key. CloudFront may forward the
header to the site's origin, depending on the behavior's origin request policy, and the origin must not be able to
read a session cookie. So the policy does not matter, and a site changes nothing about it.

- **A visitor's own `x-dna-carry` is removed** before anything else runs.
- **With different keys in the two functions** the page is served without our headers, and the second function logs it.
- **More than 8 KB is dropped**, and logged.

## Response headers DNA changes

With `viewerResponse: true` DNA can add, replace or remove headers of your site's response
([protocol](../../PROTOCOL.md#the-plan)). The changes ride in the same sealed header as the receipt, 8 KB in all; past
that the receipt goes and the changes don't. DNA can't touch a security header, a cookie, `Location` or
`Content-Type`, nor the headers CloudFront keeps to itself.

## Changes DNA makes to the request

DNA can set, add or remove a header of the request, and remove a cookie or a URL parameter, before CloudFront reads its
cache. Two things decide what your site sees:

- **The behavior's policies.** A header DNA adds reaches your site only if the cache policy or the origin request policy
  names it.
- **The cache.** On a hit your site isn't asked. If a page differs by a header DNA adds, put that header in the cache
  key, or one visitor's page is served to the next.

## What it does not do

With `viewerResponse: true` it declares revision 2 of the [protocol](../../PROTOCOL.md), otherwise none.

- **An origin answer of 400 or higher carries nothing of ours,** a header change included. CloudFront does not run the viewer-response function
  for it, so a paid request for a page that fails gets no receipt.
- **Without `viewerResponse`** there are no rules on arbitrary headers or cookies, no browser check, and a receipt or
  other header DNA sends with a pass is dropped.
- A payment answer over 40 KB, headers included, is answered `502`.
- No outcome reports and no MCP carriage.
- A request body is hashed for `content-digest` only when the trigger includes the body and it is under 40 KB.
  Otherwise the header is not forwarded and a signed request with a body is unverified.

## Failure behaviour

| What fails                                                    | The visitor gets                                                                                                           |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The decision call errors or passes its budget                 | The page, tagged `fail-open`, our credentials removed                                                                      |
| Five calls in a row fail, in one function instance            | The page with no call for 30 s, then one trial, in that instance                                                           |
| The same, for a request presenting a payment                  | `502 payment_unavailable`. It always takes the call                                                                        |
| A payment answer the adapter cannot build, or one over 40 KB  | `502`, never the page                                                                                                      |
| An error inside the adapter                                   | What a failed call gets: the page with our credentials removed, or the `502` for a payment                                 |
| An error while answering that error                           | From the raw event alone: `502` for a payment or a request it cannot read, otherwise the page with our credentials removed |
| The function cannot start, runs out of memory or is throttled | CloudFront's `503`. No code in the function can change this                                                                |

With `failMode: 'closed'` the page in the rows above is a `403`.
