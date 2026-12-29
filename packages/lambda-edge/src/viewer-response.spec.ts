import { describe, expect, it } from 'vitest';
import { cloudFrontRequest, viewerResponseEvent } from './cloudfront-event.fixture';
import { createViewerResponseHandler, edgeModeLeftOn } from './viewer-response';

describe('edgeModeLeftOn', () => {
  it.each(['pass', 'fail-open', 'disabled', 'unsampled'])('reads %s', (mode) => {
    expect(edgeModeLeftOn(cloudFrontRequest({ headers: { 'x-d3-edge': mode } }))).toBe(mode);
  });

  it('reads nothing when the header is absent', () => {
    expect(edgeModeLeftOn(cloudFrontRequest())).toBeUndefined();
  });

  it('refuses a value that is not one of our tags', () => {
    expect(edgeModeLeftOn(cloudFrontRequest({ headers: { 'x-d3-edge': 'pass; injected' } }))).toBeUndefined();
  });
});

describe('createViewerResponseHandler', () => {
  const handler = createViewerResponseHandler();

  it('tags the response with the outcome left on the request', async () => {
    const response = await handler(
      viewerResponseEvent({ 'x-d3-edge': 'pass' }, { 'content-type': 'text/html' })
    );

    expect(response?.headers?.['x-d3-edge']).toEqual([{ key: 'x-d3-edge', value: 'pass' }]);
    expect(response?.headers?.['content-type']?.[0]?.value).toBe('text/html');
  });

  it('leaves the response alone when the request carries no outcome', async () => {
    const response = await handler(viewerResponseEvent({}, { 'content-type': 'text/html' }));

    expect(response?.headers?.['x-d3-edge']).toBeUndefined();
  });

  it('does not copy an unknown value onto the response', async () => {
    const response = await handler(viewerResponseEvent({ 'x-d3-edge': 'anything' }));

    expect(response?.headers?.['x-d3-edge']).toBeUndefined();
  });
});
