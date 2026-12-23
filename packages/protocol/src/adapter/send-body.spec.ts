import { describe, expect, it } from 'vitest';
import { NO_EXCLUSIONS } from './forward-all';
import { requestFacts } from './local-rules';
import { profileAsksForBody, requestBodyField, SEND_BODY_MAX_BYTES } from './send-body';

const bytes = (length: number, fill = 0xff) => new Uint8Array(length).fill(fill).buffer;

describe('requestBodyField', () => {
  const asked = { asked: true, allowed: true };

  it('sends any body as base64, bytes that are no text included', () => {
    expect(requestBodyField(new TextEncoder().encode('a=1&b=é').buffer as ArrayBuffer, asked)).toEqual({
      body: { base64: 'YT0xJmI9w6k=' },
    });
    expect(requestBodyField(bytes(3), asked)).toEqual({ body: { base64: '////' } });
  });

  it('says a body is empty, so DNA is not left to ask again', () => {
    expect(requestBodyField(bytes(0), asked)).toEqual({ body: { base64: '' } });
  });

  it('sends a body at the cap whole, and names one past it as too large rather than cut it', () => {
    const whole = requestBodyField(bytes(SEND_BODY_MAX_BYTES), asked).body;

    expect(whole).toEqual({ base64: expect.any(String) });
    expect('base64' in whole! && atob(whole.base64).length).toBe(SEND_BODY_MAX_BYTES);
    expect(requestBodyField(bytes(SEND_BODY_MAX_BYTES + 1), asked)).toEqual({
      body: { omitted: 'too-large' },
    });
  });

  it('sends nothing unasked', () => {
    expect(requestBodyField(bytes(3), { asked: false, allowed: true })).toEqual({});
  });

  it.each([true, false])('never sends a body the site keeps back, and says so (asked: %s)', (wanted) => {
    expect(requestBodyField(bytes(3), { asked: wanted, allowed: false })).toEqual({
      body: { omitted: 'site' },
    });
  });
});

describe('profileAsksForBody', () => {
  const profile = {
    id: 'p',
    ttlSeconds: 300,
    rules: [],
    sendBody: [{ path: { op: 'prefix' as const, value: '/api' }, method: ['POST'] }],
  };
  const facts = (path: string, method: string) =>
    requestFacts(new Request(`https://a.example${path}`, { method }), NO_EXCLUSIONS);

  it('asks only for the requests the profile names', () => {
    expect(profileAsksForBody(profile, facts('/api/quote', 'POST'))).toBe(true);
    expect(profileAsksForBody(profile, facts('/api/quote', 'PUT'))).toBe(false);
    expect(profileAsksForBody(profile, facts('/login', 'POST'))).toBe(false);
    expect(profileAsksForBody(null, facts('/api/quote', 'POST'))).toBe(false);
  });

  it('asks for none on a path it cannot read for certain', () => {
    expect(profileAsksForBody(profile, facts('/%61pi/quote', 'POST'))).toBe(false);
  });
});
