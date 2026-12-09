import { describe, expect, it } from 'vitest';
import { dropStampHeaders, isStampHeaderName, STAMP_HEADER, stampOf, withStampHeader } from './stamp';

const CRLF = String.fromCharCode(13, 10);
const JWS = 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJyZXFfMSJ9.c2lnLV8';
const page = (headers?: Record<string, string>): Request =>
  new Request('https://ai.d3.com/page', { headers });

describe('stampOf', () => {
  it.each([JWS, 'a.b-c_d', 'A'.repeat(2048), '0'])('accepts %s', (stamp) => {
    expect(stampOf({ stamp })).toBe(stamp);
  });

  it.each([
    ['empty', ''],
    ['a space', 'a b'],
    ['a CRLF', `abc${CRLF}x-evil: 1`],
    ['a lone LF', 'abc\n'],
    ['a comma', 'a,b'],
    ['a colon', 'a:b'],
    ['base64 padding', 'abc='],
    ['standard base64 plus', 'a+b'],
    ['standard base64 slash', 'a/b'],
    ['a non-ASCII letter', 'café'],
    ['over 2048 bytes', 'a'.repeat(2049)],
  ])('rejects %s', (_, stamp) => {
    expect(stampOf({ stamp })).toBeNull();
  });

  it('rejects a value that is not a string, and a payment without one', () => {
    expect(stampOf({ stamp: 42 as unknown as string })).toBeNull();
    expect(stampOf({ stamp: null as unknown as string })).toBeNull();
    expect(stampOf({})).toBeNull();
    expect(stampOf(undefined)).toBeNull();
  });
});

describe('isStampHeaderName', () => {
  it.each(['x-d3-stamp', 'X-D3-Stamp', 'X_D3_Stamp', 'x_d3-STAMP'])('matches %s', (name) => {
    expect(isStampHeaderName(name)).toBe(true);
  });

  it.each(['x-d3-tier', 'x-d3-stamp-id', 'stamp', 'x-d3-stamps', 'x-d3-settlement'])(
    'does not match %s',
    (name) => {
      expect(isStampHeaderName(name)).toBe(false);
    }
  );
});

describe('dropStampHeaders', () => {
  it('drops the header in every spelling and keeps the rest', () => {
    const headers = new Headers({ 'x-d3-stamp': 'a', 'user-agent': 'agent' });
    headers.set('X_D3_Stamp', 'b');
    dropStampHeaders(headers);
    expect([...headers.keys()]).toEqual(['user-agent']);
  });
});

describe('withStampHeader', () => {
  it('sets the header from a valid stamp', () => {
    const request = withStampHeader(page({ 'user-agent': 'agent' }), { stamp: JWS });
    expect(request.headers.get(STAMP_HEADER)).toBe(JWS);
    expect(request.headers.get('user-agent')).toBe('agent');
    expect(request.url).toBe('https://ai.d3.com/page');
  });

  it('returns the request untouched for no stamp or an invalid one', () => {
    const request = page();
    expect(withStampHeader(request, undefined)).toBe(request);
    expect(withStampHeader(request, {})).toBe(request);
    expect(withStampHeader(request, { stamp: `a${CRLF}b` })).toBe(request);
    expect(withStampHeader(request, { stamp: 'a'.repeat(2049) })).toBe(request);
    expect(withStampHeader(request, { stamp: 'a b' }).headers.get(STAMP_HEADER)).toBeNull();
  });
});
