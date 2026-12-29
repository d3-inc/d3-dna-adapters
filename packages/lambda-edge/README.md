# DNA adapter for Amazon CloudFront (Lambda@Edge)

Two Lambda@Edge functions that put DNA in front of a CloudFront distribution without a DNS change. The
viewer-request function asks DNA for a decision and passes the request on or answers `403`. The optional
viewer-response function tags a passed response with `x-d3-edge`.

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
        Viewer request-->>CloudFront: the request, our credentials removed
        CloudFront-->>Viewer response: the response, from cache or the origin
        Viewer response-->>Visitor: the response, tagged x-d3-edge
    end
```

## Use

Lambda@Edge gives a function no environment variables, so the settings are part of the bundle.

```js
// viewer-request, an ES module so the warm-up can be awaited at load
import { createViewerRequestHandler, warmUp } from '@d3-inc/d3-dna-lambda-edge';

const config = { apiKey: '<your adapter key>' };
export const handler = createViewerRequestHandler(config);
await warmUp(config);
```

```js
// viewer-response
import { createViewerResponseHandler } from '@d3-inc/d3-dna-lambda-edge';

export const handler = createViewerResponseHandler();
```

Bundle each into one file, create the functions in US East (N. Virginia) on `nodejs22.x`, publish a version of
each, and attach the versions to a cache behavior as the viewer-request and viewer-response triggers. The
function's role must trust both `lambda.amazonaws.com` and `edgelambda.amazonaws.com`.

Set the viewer-request function's timeout to 30 seconds. Lambda's default is 3 seconds, which is shorter than the
budget of a request presenting a payment. On a test distribution CloudFront accepted 30 seconds on a viewer
trigger, and a run of 10 seconds returned its own answer. Whatever the timeout, the adapter ends its call half a
second before the run would end, so the visitor gets the adapter's answer and not CloudFront's `503`.

| Setting              | Default        | Meaning                                                   |
| -------------------- | -------------- | --------------------------------------------------------- |
| `apiKey`             | none           | The org's adapter key. Without one DNA is off             |
| `endpoint`           | DNA production | The decision URL. Empty turns DNA off                     |
| `enabled`            | `true`         | `false` turns DNA off with the key in place               |
| `timeoutMs`          | `500`          | Budget for the decision call                              |
| `paymentTimeoutMs`   | `15000`        | Budget for a request presenting a payment                 |
| `failMode`           | `open`         | `closed` answers `403` when the decision call fails       |
| `sampleRate`         | `1`            | Share of requests sent for a decision                     |
| `debugLogRawPayload` | `false`        | Sends every header but the credentials, for DNA's own log |

## The connection to DNA

The adapter keeps its connection to DNA between runs, for up to 50 seconds idle. Node's own `fetch` closes one after
4 seconds, and a new TLS handshake at 128 MB takes most of the 500 ms budget. If a kept connection turns out to be
closed, the call is sent once more on a new one. A request presenting a payment never takes that path, because its
call may settle a payment and must be sent once.

## What it does not do

It sends no `adapterSet`, so DNA reads it as revision 0:

- Rules on any header or cookie, and the browser check, need revision 1 or 2. Both require our `Set-Cookie` on a
  passed response, and a viewer-request function cannot hand one to the viewer-response function except on the
  request the origin also receives.
- A payment answer over 40 KB, headers included, is answered `502`.
- A receipt or other header DNA sends with a pass is dropped.
- No outcome reports.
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
