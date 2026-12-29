import type { CloudFrontRequest, CloudFrontResultResponse } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { cloudFrontRequest } from './cloudfront-event.fixture';
import { cleanedOr, lastResortAnswer } from './last-resort';

const HANDOFF = `${'a'.repeat(22)}.${'b'.repeat(43)}`;

const passedOn = (result: unknown) => result as CloudFrontRequest;
const answered = (result: unknown) => result as CloudFrontResultResponse;

describe('cleanedOr', () => {
  it('returns the cleaned value', () => {
    expect(cleanedOr('dropped', () => 'clean')).toBe('clean');
  });

  it('returns the safe value when cleaning throws', () => {
    expect(
      cleanedOr('dropped', () => {
        throw new Error('unreadable');
      })
    ).toBe('dropped');
  });
});

describe('lastResortAnswer', () => {
  it('passes the request on with our cookies, our headers and our parameters removed', () => {
    const request = cloudFrontRequest({
      uri: '/article',
      querystring: 'page=2&d3pay_browser=answer',
      headers: {
        Cookie: 'session=abc; __Secure-d3visitor=v1; __Host-d3person=pass',
        'D3pay-Person': 'pass',
        Accept: 'text/html',
      },
    });

    const result = passedOn(lastResortAnswer(request, 'open'));

    expect(result.headers.cookie).toEqual([{ key: 'Cookie', value: 'session=abc' }]);
    expect(result.headers['d3pay-person']).toBeUndefined();
    expect(result.headers.accept?.[0]?.value).toBe('text/html');
    expect(result.querystring).toBe('page=2');
    expect(result.uri).toBe('/article');
    expect(result.headers['x-d3-edge']).toEqual([{ key: 'x-d3-edge', value: 'fail-open' }]);
  });

  it('leaves a request with nothing of ours as it came, but for the outcome', () => {
    const request = cloudFrontRequest({ querystring: 'a=%20b&c', headers: { Cookie: ['one=1', 'two=2'] } });
    const before = structuredClone(request);

    const result = passedOn(lastResortAnswer(request, 'open'));

    expect(result).toEqual({
      ...before,
      headers: { ...before.headers, 'x-d3-edge': [{ key: 'x-d3-edge', value: 'fail-open' }] },
    });
  });

  it.each([
    ['a payment header', { headers: { 'Payment-Signature': 'credential' } }],
    ['our session cookie', { headers: { Cookie: 'session=abc; __Host-d3pay=credential' } }],
    ['a handoff on the URL', { querystring: `d3pay_handoff=${HANDOFF}` }],
  ])('answers 502, never the page, for %s', (_where, shape) => {
    const result = answered(lastResortAnswer(cloudFrontRequest(shape), 'open'));

    expect(result.status).toBe('502');
    expect(JSON.parse(result.body!)).toEqual({ error: 'payment_unavailable' });
    expect(result.headers?.['x-d3-edge']?.[0]?.value).toBe('fail-closed');
  });

  it('answers 502 for a payment header whose first value is empty and whose second is not', () => {
    const request = cloudFrontRequest({ headers: { 'Payment-Signature': ['', 'credential'] } });

    expect(answered(lastResortAnswer(request, 'open')).status).toBe('502');
  });

  it('answers 502 when it cannot read the request well enough to rule a payment out', () => {
    const request = cloudFrontRequest();
    Reflect.set(request.headers, 'cookie', 'not the list CloudFront sends');

    expect(answered(lastResortAnswer(request, 'open')).status).toBe('502');
  });

  it('blocks instead of passing on when the site chose to fail closed', () => {
    const result = answered(lastResortAnswer(cloudFrontRequest(), 'closed'));

    expect(result.status).toBe('403');
    expect(result.headers?.['x-d3-edge']?.[0]?.value).toBe('fail-closed');
  });
});
