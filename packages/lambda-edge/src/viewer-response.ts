import { EDGE_MODES } from '@d3-inc/d3-dna-protocol';
import type { CloudFrontRequest, CloudFrontResponseEvent, CloudFrontResponseResult } from 'aws-lambda';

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
 * The viewer-response function: tags a passed response with `x-d3-edge`. Optional: without it enforcement is
 * the same and a passed response carries no tag.
 */
export function createViewerResponseHandler() {
  return async function viewerResponse(event: CloudFrontResponseEvent): Promise<CloudFrontResponseResult> {
    const { request, response } = event.Records[0]!.cf;
    const mode = edgeModeLeftOn(request);
    if (mode !== undefined) response.headers[EDGE_MODE_HEADER] = [{ key: EDGE_MODE_HEADER, value: mode }];

    return response;
  };
}
