import { describe, expect, it } from 'vitest';
import type { ClientDecision, Profile } from '../types';
import vectorFile from '../vectors/held-values.json';
import { debugHeadersOf } from './debug-headers';
import { extractPayload, HEADER_LENGTH_CAPS } from './extract';
import { forwardAll, NO_EXCLUSIONS } from './forward-all';
import { NO_VALUES } from './held-values';
import { againAsksForValues, valuesToSend } from './send-values';

interface HeldCase {
  name: string;
  headers: Record<string, string>;
  cookie?: string;
  exclude?: { headers: string[]; cookies: string[] };
  send?: { headers: string[]; cookies: string[] };
  expect: {
    headers: Record<string, string>;
    cookies: Record<string, string>;
    held: { headers: string[]; cookies: string[] };
    droppedUnlisted?: { headers: boolean; cookies: boolean };
  };
}

describe('the held-values vectors', () => {
  it.each(vectorFile.cases as unknown as HeldCase[])(
    '$name',
    ({ headers, cookie, exclude, send, expect: want }) => {
      const request = new Headers({ ...headers, ...(cookie === undefined ? {} : { cookie }) });
      const out = forwardAll(request, exclude ?? NO_EXCLUSIONS, HEADER_LENGTH_CAPS, send);
      expect({ ...out.headers }).toEqual(want.headers);
      expect({ ...out.cookies }).toEqual(want.cookies);
      expect(out.held.headers.sort()).toEqual([...want.held.headers].sort());
      expect(out.held.cookies).toEqual(want.held.cookies);
      expect(out.droppedUnlisted).toEqual(want.droppedUnlisted ?? { headers: false, cookies: false });
    }
  );
});

describe('what a call says it held', () => {
  const request = () =>
    new Request('https://a.example/', { headers: { 'x-api-key': 'k3y', cookie: 'session=s3cret' } });

  it('names the values it held and carries none of them anywhere', async () => {
    const payload = await extractPayload(request(), { adapterSet: 3, debugHeaders: true });
    expect(payload.held).toEqual({ headers: ['x-api-key'], cookies: ['session'] });
    expect(JSON.stringify(payload)).not.toMatch(/k3y|s3cret/);
  });

  it('says nothing when it held nothing', async () => {
    const plain = new Request('https://a.example/', { headers: { 'x-partner': 'p' } });
    expect(await extractPayload(plain, { adapterSet: 3 })).not.toHaveProperty('held');
  });

  it('holds nothing below revision 2, which never forwarded them', async () => {
    expect(await extractPayload(request())).not.toHaveProperty('held');
  });

  it('still drops an asked-for value past its cap by name, so padding never reads as held', () => {
    const headers = new Headers({ cookie: `tier=${'g'.repeat(3000)}` });
    const out = forwardAll(headers, NO_EXCLUSIONS, HEADER_LENGTH_CAPS, { headers: [], cookies: ['tier'] });
    expect(out.droppedCookies).toEqual(['tier']);
    expect(out.held.cookies).toEqual([]);
  });

  it('keeps an asked-for cookie past hundreds of others', () => {
    const pad = Array.from({ length: 300 }, (_, i) => `p${i}=1`).join('; ');
    const headers = new Headers({ cookie: `${pad}; tier=gold` });
    const out = forwardAll(headers, NO_EXCLUSIONS, HEADER_LENGTH_CAPS, { headers: [], cookies: ['tier'] });
    expect({ ...out.cookies }).toEqual({ tier: 'gold' });
  });
});

describe('debugHeadersOf', () => {
  it('leaves out a header that reads like a credential', () => {
    expect(
      debugHeadersOf([
        ['X-Api-Key', 'k'],
        ['x-partner', 'p'],
      ])
    ).toEqual({ 'x-partner': 'p' });
  });
});

describe('againAsksForValues', () => {
  const asks = (again: unknown) => againAsksForValues({ action: 'pass', again } as ClientDecision);

  it('reads the names of both kinds', () => {
    expect(asks({ send: ['values'], values: { headers: ['x-api-key'], cookies: ['tier'] } })).toEqual({
      headers: ['x-api-key'],
      cookies: ['tier'],
    });
  });

  it('reads names only when `send` asks for values', () => {
    expect(asks({ send: ['body'], values: { cookies: ['tier'] } })).toEqual(NO_VALUES);
    expect(asks({ send: ['values'], values: ['tier'] })).toEqual(NO_VALUES);
  });

  it('leaves out a name it may never send, and one past the limit', () => {
    const many = Array.from({ length: 40 }, (_, i) => `c${i}`);
    const out = asks({
      send: ['values'],
      values: { headers: ['authorization', 'X-Upper', 7, 'x-api-key'], cookies: ['__Host-d3pay', ...many] },
    });
    expect(out.headers).toEqual(['x-api-key']);
    expect(out.cookies).toEqual(many.slice(0, 32));
  });
});

describe('valuesToSend', () => {
  it('joins the names the site sends, the profile asks for and the `again` asks for', () => {
    const profile = { sendValues: { headers: ['x-b'], cookies: ['p'] } } as unknown as Profile;
    expect(valuesToSend({ headers: ['x-a'], cookies: [] }, profile, { headers: [], cookies: ['g'] })).toEqual(
      { headers: ['x-a', 'x-b'], cookies: ['p', 'g'] }
    );
    expect(valuesToSend(NO_VALUES, null)).toEqual(NO_VALUES);
  });
});
