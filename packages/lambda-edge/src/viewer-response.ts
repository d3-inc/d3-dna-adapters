import { EDGE_MODES, edgeLogger, withPaymentHeaders } from '@d3-inc/d3-dna-protocol';
import type {
  CloudFrontHeaders,
  CloudFrontRequest,
  CloudFrontResponseEvent,
  CloudFrontResponseResult,
} from 'aws-lambda';
import { CARRY_HEADER, createCarrySeal, type Carried } from './carry';
import { appendIfRepresentable } from './cloudfront-request';
import { cloudFrontAcceptsHeader } from './cloudfront-response';
import type { LambdaEdgeConfig } from './config';

const log = edgeLogger('lambda-edge');

const EDGE_MODE_HEADER = 'x-d3-edge';

// `disabled` and `unsampled` are tags only: no report carries them, so `EDGE_MODES` leaves them out.
const RESPONSE_TAGS: ReadonlySet<string> = new Set([...EDGE_MODES, 'disabled', 'unsampled']);

/**
 * The outcome the viewer-request function left on the request, or `undefined` for anything else under that
 * name: the value becomes a response header, so only a known tag may pass.
 */
export function edgeModeLeftOn(request: CloudFrontRequest): string | undefined {
  const value = request.headers[EDGE_MODE_HEADER]?.[0]?.value;
  return value !== undefined && RESPONSE_TAGS.has(value) ? value : undefined;
}

/**
 * DNA's headers on the site's own response, by the rules every adapter shares: a `Set-Cookie` is added beside
 * the site's, and the response is made private. Headers DNA does not touch stay exactly as CloudFront gave them.
 */
export function decorate(headers: CloudFrontHeaders, carried: Carried): void {
  const before = new Headers();
  for (const [name, values] of Object.entries(headers)) {
    for (const { value } of values) appendIfRepresentable(before, name, value);
  }

  const after = withPaymentHeaders(new Response(null, { headers: before }), carried).headers;
  after.forEach((value, name) => {
    if (name === 'set-cookie' || before.get(name) === value || !cloudFrontAcceptsHeader(name)) return;

    headers[name] = [{ key: name, value }];
  });

  const added = after.getSetCookie().slice(before.getSetCookie().length);
  if (added.length > 0) {
    headers['set-cookie'] = [
      ...(headers['set-cookie'] ?? []),
      ...added.map((value) => ({ key: 'Set-Cookie', value })),
    ];
  }
}

/**
 * The viewer-response function: tags a passed response with `x-d3-edge`, and with the key puts DNA's receipt and
 * cookies on it. CloudFront does not run it when the origin answers 400 or higher.
 */
export function createViewerResponseHandler(config: Pick<LambdaEdgeConfig, 'apiKey'> = {}) {
  const carrySeal = config.apiKey ? createCarrySeal(config.apiKey) : null;

  return async function viewerResponse(event: CloudFrontResponseEvent): Promise<CloudFrontResponseResult> {
    const { request, response } = event.Records[0]!.cf;
    const mode = edgeModeLeftOn(request);
    if (mode !== undefined) response.headers[EDGE_MODE_HEADER] = [{ key: EDGE_MODE_HEADER, value: mode }];

    const value = request.headers[CARRY_HEADER]?.[0]?.value;
    if (value === undefined) return response;

    const carried = carrySeal?.open(value) ?? null;
    if (carried === null) {
      log.error(
        'cannot open what the viewer-request function carried: do both functions have the same apiKey?'
      );
      return response;
    }

    try {
      decorate(response.headers, carried);
    } catch (err) {
      log.error('response headers dropped', { err });
    }

    return response;
  };
}
