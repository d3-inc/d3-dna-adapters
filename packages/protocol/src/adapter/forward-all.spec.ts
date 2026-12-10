import { describe, expect, it } from 'vitest';
import {
  FORWARDED_MAX_TOTAL_LENGTH,
  FORWARDED_VALUE_MAX_LENGTH,
  echoedExclusions,
  exclusionOverflowWarning,
  forwardAll,
  NO_EXCLUSIONS,
  parseExclusionList,
  requestExclusions,
  withheldOf,
} from './forward-all';
import {
  CREDENTIAL_HEADERS,
  FORWARDED_MAX_NAMES,
  MCP_DNA_KEY_HEADER,
  NEVER_FORWARDED_HEADERS,
} from './forwarding.constants';
import { NAMESPACE_MAX_TOTAL_LENGTH, NAMESPACE_NAME_MAX_LENGTH } from '../namespace';

const NO_CAPS = new Map<string, number>();

describe('forwardAll', () => {
  it('forwards every header but the never-forwarded, lowercased', () => {
    const headers = new Headers({
      'X-Partner-Id': 'acme',
      'user-agent': 'Bot/1',
      authorization: 'Bearer t',
      'proxy-authorization': 'Basic x',
      connection: 'keep-alive',
      'content-length': '0',
      host: 'a.com',
      [MCP_DNA_KEY_HEADER]: 'dna_k_secret',
    });
    const out = forwardAll(headers, NO_EXCLUSIONS, NO_CAPS);
    expect(out.headers).toEqual({ 'x-partner-id': 'acme', 'user-agent': 'Bot/1' });
    expect(out.droppedHeaders).toEqual([]);
  });

  it('never sends authorization, whatever the site lists', () => {
    expect(NEVER_FORWARDED_HEADERS.has('authorization')).toBe(true);
    const out = forwardAll(new Headers({ authorization: 'Bearer t' }), NO_EXCLUSIONS, NO_CAPS);
    expect(out.headers).toEqual({});
  });

  it('never sends a conventional credential header, in any case', () => {
    const named = [
      'x-api-key',
      'api-key',
      'x-auth-token',
      'x-access-token',
      'x-csrf-token',
      'x-xsrf-token',
      'x-amz-security-token',
      'x-goog-api-key',
      'x-session-token',
    ];
    for (const name of named) expect(CREDENTIAL_HEADERS).toContain(name);

    const headers = new Headers([
      ...CREDENTIAL_HEADERS.map((name): [string, string] => [name.toUpperCase(), 'secret']),
      ['x-partner', 'acme'],
    ]);
    const out = forwardAll(headers, NO_EXCLUSIONS, NO_CAPS);
    expect(out.headers).toEqual({ 'x-partner': 'acme' });
    expect(out.droppedHeaders).toEqual([]);
  });

  it('withholds an excluded header and an excluded cookie', () => {
    const out = forwardAll(
      new Headers({ 'x-internal': 'k', 'x-other': 'o', cookie: 'sid=1; cart=2' }),
      { headers: ['x-internal'], cookies: ['sid'] },
      NO_CAPS
    );
    expect(out.headers).toEqual({ 'x-other': 'o' });
    expect(out.cookies).toEqual({ cart: '2' });
  });

  it('splits cookies by name, never sends the raw header, and leaves our two cookies to their own headers', () => {
    const out = forwardAll(
      new Headers({ cookie: 'theme=dark; __Host-d3pay=s; __Host-d3person=p; a=b=c' }),
      NO_EXCLUSIONS,
      NO_CAPS
    );
    expect(out.headers).toEqual({});
    expect(out.cookies).toEqual({ theme: 'dark', a: 'b=c' });
  });

  it('drops a value past the default cap and names it', () => {
    const long = 'x'.repeat(FORWARDED_VALUE_MAX_LENGTH + 1);
    const out = forwardAll(
      new Headers({ 'x-long': long, 'x-ok': 'v', cookie: `big=${long}` }),
      NO_EXCLUSIONS,
      NO_CAPS
    );
    expect(out.headers).toEqual({ 'x-ok': 'v' });
    expect(out.droppedHeaders).toEqual(['x-long']);
    expect(out.droppedCookies).toEqual(['big']);
  });

  it('drops the longest values first once the total is over, and names each', () => {
    const value = (n: number) => 'v'.repeat(n);
    const sizeEach = FORWARDED_VALUE_MAX_LENGTH - 10;
    const count = Math.ceil(FORWARDED_MAX_TOTAL_LENGTH / sizeEach) + 1;
    const init: Record<string, string> = { 'x-short': 'tiny' };
    for (let i = 0; i < count; i++) init[`x-h${i}`] = value(sizeEach - i);

    const out = forwardAll(new Headers(init), NO_EXCLUSIONS, NO_CAPS);
    const kept = Object.entries(out.headers).reduce((sum, [n, v]) => sum + n.length + v.length, 0);
    expect(kept).toBeLessThanOrEqual(FORWARDED_MAX_TOTAL_LENGTH);
    expect(out.headers['x-short']).toBe('tiny');
    // x-h0 is the longest, so it goes first.
    expect(out.droppedHeaders[0]).toBe('x-h0');
    expect(out.headers['x-h0']).toBeUndefined();
  });

  it('applies a named cap instead of the default, outside the total', () => {
    const caps = new Map([['x-scitt-receipt', 10_000]]);
    const receipt = 'r'.repeat(9_000);
    const out = forwardAll(new Headers({ 'x-scitt-receipt': receipt }), NO_EXCLUSIONS, caps);
    expect(out.headers['x-scitt-receipt']).toBe(receipt);

    const over = forwardAll(new Headers({ 'x-scitt-receipt': 'r'.repeat(10_001) }), NO_EXCLUSIONS, caps);
    expect(over.droppedHeaders).toEqual(['x-scitt-receipt']);
  });
});

describe('forwardAll, hostile shapes', () => {
  it('keeps the first of a repeated cookie, as the origin reads it', () => {
    expect(
      forwardAll(new Headers({ cookie: 'plan=free; plan=pro' }), NO_EXCLUSIONS, NO_CAPS).cookies
    ).toEqual({
      plan: 'free',
    });
  });

  it('keeps a header or cookie named __proto__ instead of losing it', () => {
    const out = forwardAll(
      new Headers([
        ['__proto__', 'h'],
        ['cookie', '__proto__=c'],
      ]),
      NO_EXCLUSIONS,
      NO_CAPS
    );
    expect(Object.keys(out.headers)).toEqual(['__proto__']);
    expect(Object.keys(out.cookies)).toEqual(['__proto__']);
  });

  it("never sends the platform's own credentials for the site", () => {
    const out = forwardAll(
      new Headers({
        'x-vercel-oidc-token': 'eyJ',
        'cf-access-jwt-assertion': 'eyJ',
        'cf-access-client-secret': 's',
        'x-ok': '1',
      }),
      NO_EXCLUSIONS,
      NO_CAPS
    );
    expect(out.headers).toEqual({ 'x-ok': '1' });
  });
});

describe('exclusionOverflowWarning', () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `x-${i}`);

  it('says nothing at the cap, and names each kind past it', () => {
    expect(exclusionOverflowWarning({ headers: names(FORWARDED_MAX_NAMES), cookies: [] })).toBeUndefined();
    expect(exclusionOverflowWarning({ headers: names(FORWARDED_MAX_NAMES + 1), cookies: [] })).toBe(
      `DNA_EXCLUDE_HEADERS lists 129 names, past the 128 DNA is sent: it reads any header a request lacks as kept back, and skips the rules that check one`
    );
    expect(exclusionOverflowWarning({ headers: names(130), cookies: names(129) })).toMatch(
      /^DNA_EXCLUDE_HEADERS lists 130 names.*; DNA_EXCLUDE_COOKIES lists 129 names.*any cookie a request lacks/
    );
  });
});

describe('parseExclusionList', () => {
  it('reads comma-separated names, trimmed, deduplicated, and empty as none', () => {
    expect(parseExclusionList(' A ,b,,a', { lowercase: true })).toEqual(['a', 'b']);
    expect(parseExclusionList('Sid,sid', { lowercase: false })).toEqual(['Sid', 'sid']);
    expect(parseExclusionList(undefined, { lowercase: true })).toEqual([]);
    expect(parseExclusionList('', { lowercase: true })).toEqual([]);
  });

  it('keeps every name past the wire cap, so none of them is forwarded', () => {
    const names = Array.from({ length: FORWARDED_MAX_NAMES + 2 }, (_, i) => `x-secret-${i}`);
    const parsed = parseExclusionList(names.join(','), { lowercase: true });
    expect(parsed).toHaveLength(FORWARDED_MAX_NAMES + 2);

    const last = names[names.length - 1];
    const sent = forwardAll(new Headers({ [last]: 'k' }), { headers: parsed, cookies: [] }, NO_CAPS);
    expect(sent.headers[last]).toBeUndefined();
  });
});

describe('echoedExclusions', () => {
  it('caps each echoed list and flags the kind that overflowed', () => {
    const headers = Array.from({ length: FORWARDED_MAX_NAMES + 1 }, (_, i) => `x-${i}`);
    const echo = echoedExclusions({ headers, cookies: ['sid'] });
    expect(echo.excluded.headers).toHaveLength(FORWARDED_MAX_NAMES);
    expect(echo.excluded.cookies).toEqual(['sid']);
    expect(echo.overflow).toEqual({ headers: true, cookies: false });
  });
});

describe('withheldOf', () => {
  it('says nothing when the site keeps nothing back and every drop is listed', () => {
    expect(withheldOf(NO_EXCLUSIONS, { headers: false, cookies: false })).toEqual({});
  });

  it('echoes the exclusions, and flags a kind whose drops or exclusions outran their lists', () => {
    const many = Array.from({ length: FORWARDED_MAX_NAMES + 1 }, (_, i) => `x-h${i}`);
    const withheld = withheldOf({ headers: many, cookies: ['sid'] }, { headers: false, cookies: true });
    expect(withheld.excluded?.headers).toHaveLength(FORWARDED_MAX_NAMES);
    expect(withheld.excluded?.cookies).toEqual(['sid']);
    expect(withheld.droppedUnlisted).toEqual({ headers: true, cookies: true });
  });
});

/**
 * The visitor id is `Path=/` and newly set, which is last in the jar a browser
 * sends (RFC 6265 section 5.4) and so the first to fall past a shared cap.
 */
describe('forwardAll and the names that are ours', () => {
  const jarOf = (pairs: Record<string, string>): Headers =>
    new Headers({
      cookie: Object.entries(pairs)
        .map(([name, value]) => `${name}=${value}`)
        .join('; '),
    });

  const crowd = (count: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`c${i}`, 'v']));

  it('forwards the visitor id behind a jar past the shared cap', () => {
    const out = forwardAll(jarOf({ ...crowd(400), '__Secure-d3visitor': 'token' }), NO_EXCLUSIONS, NO_CAPS);

    expect(out.cookies['__Secure-d3visitor']).toBe('token');
    expect(Object.keys(out.cookies).filter((n) => n.startsWith('c'))).toHaveLength(256);
    expect(out.droppedCookies.length).toBeGreaterThan(0);
  });

  it('forwards a host-scoped id behind them too', () => {
    const pad = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`__Host-d3pad${i}`, 'v']));
    const out = forwardAll(jarOf({ ...pad, '__Host-d3visitor': 'token' }), NO_EXCLUSIONS, NO_CAPS);

    expect(out.cookies['__Host-d3visitor']).toBe('token');
  });

  it('forwards it behind any number of cookies wearing our prefix', () => {
    const pad = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`__Secure-d3pad${i}`, 'v']));
    const out = forwardAll(jarOf({ ...pad, '__Secure-d3visitor': 'token' }), NO_EXCLUSIONS, NO_CAPS);

    expect(out.cookies['__Secure-d3visitor']).toBe('token');
    expect(Object.keys(out.cookies).filter((n) => n.startsWith('__Secure-d3pad'))).toHaveLength(8);
    expect(out.droppedCookies).toEqual([]);
  });

  it('forwards it where the jar fills the total budget', () => {
    const fat = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`c${i}`, 'v'.repeat(FORWARDED_VALUE_MAX_LENGTH)])
    );
    const out = forwardAll(jarOf({ ...fat, '__Secure-d3visitor': 'token' }), NO_EXCLUSIONS, NO_CAPS);

    expect(out.cookies['__Secure-d3visitor']).toBe('token');
    expect(out.droppedCookies.length).toBeGreaterThan(0);
  });

  it('names a cookie we set that it had to drop for size, and no other', () => {
    const out = forwardAll(
      jarOf({
        '__Secure-d3visitor': 'v'.repeat(FORWARDED_VALUE_MAX_LENGTH + 1),
        '__Secure-d3pad': 'v'.repeat(FORWARDED_VALUE_MAX_LENGTH + 1),
      }),
      NO_EXCLUSIONS,
      NO_CAPS
    );

    expect(out.cookies['__Secure-d3visitor']).toBeUndefined();
    expect(out.droppedCookies).toEqual(['__Secure-d3visitor']);
  });

  // Each of these used to reach FORWARDED_MAX_NAMES, and an overflowing list is
  // the endpoint's reason never to mint an id.
  it('drops a squatter unnamed, whatever its name length or number', () => {
    const long = { [`__Secure-d3${'x'.repeat(NAMESPACE_NAME_MAX_LENGTH)}`]: 'v' };
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`__Secure-d3pad${i}`, 'v']));
    const out = forwardAll(
      jarOf({ ...long, ...many, '__Secure-d3visitor': 'V', sid: '1' }),
      NO_EXCLUSIONS,
      NO_CAPS
    );

    expect(out.cookies['__Secure-d3visitor']).toBe('V');
    expect(out.cookies.sid).toBe('1');
    expect(out.droppedCookies).toEqual([]);
    expect(out.droppedUnlisted.cookies).toBe(false);
  });

  it('bounds what a visitor can add outside the shared total', () => {
    const fat = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`__Secure-d3pad${i}`, 'v'.repeat(2000)])
    );
    const out = forwardAll(jarOf({ ...fat, '__Secure-d3visitor': 'V' }), NO_EXCLUSIONS, NO_CAPS);

    const ours = Object.entries(out.cookies).filter(([n]) => n.startsWith('__Secure-d3'));
    const size = ours.reduce((sum, [n, v]) => sum + n.length + v.length, 0);
    expect(out.cookies['__Secure-d3visitor']).toBe('V');
    expect(size).toBeLessThanOrEqual(NAMESPACE_MAX_TOTAL_LENGTH + '__Secure-d3visitor'.length + 1);
  });

  it('still lets a site keep ours back by name', () => {
    const out = forwardAll(
      jarOf({ '__Secure-d3visitor': 'token' }),
      { headers: [], cookies: ['__Secure-d3visitor'] },
      NO_CAPS
    );
    expect(out.cookies['__Secure-d3visitor']).toBeUndefined();
  });
});

describe('requestExclusions', () => {
  const jar = (cookie: string) => new Headers({ cookie });

  it('keeps back every cookie of the site by default, after its own list, each name once', () => {
    const out = requestExclusions(
      jar('plan=pro; sid=s; plan=again; cart=c'),
      { headers: ['x-internal'], cookies: ['cart', 'gone'] },
      { forwardCookies: false }
    );
    expect(out).toEqual({ headers: ['x-internal'], cookies: ['cart', 'gone', 'plan', 'sid'] });
  });

  it('still lets ours through, so the visitor id and the pay session reach DNA', () => {
    const out = requestExclusions(
      jar('__Host-d3visitor=v; __Secure-d3visitor=z; __Host-d3pay=p; __Host-d3person=q; theme=dark'),
      NO_EXCLUSIONS,
      { forwardCookies: false }
    );
    expect(out.cookies).toEqual(['theme']);

    const forwarded = forwardAll(
      jar('__Host-d3visitor=v; theme=dark'),
      requestExclusions(jar('__Host-d3visitor=v; theme=dark'), NO_EXCLUSIONS, { forwardCookies: false }),
      NO_CAPS
    );
    expect(forwarded.cookies).toEqual({ '__Host-d3visitor': 'v' });
  });

  it('leaves the site list alone once the site opts in', () => {
    const exclude = { headers: [], cookies: ['sid'] };
    expect(requestExclusions(jar('plan=pro; sid=s'), exclude, { forwardCookies: true })).toBe(exclude);
  });

  it('flags cookies unlisted when a jar outgrows the echo, rather than reading the rest as absent', () => {
    const many = Array.from({ length: FORWARDED_MAX_NAMES + 1 }, (_, i) => `c${i}=1`).join('; ');
    const exclude = requestExclusions(jar(many), NO_EXCLUSIONS, { forwardCookies: false });
    const forwarded = forwardAll(jar(many), exclude, NO_CAPS);
    expect(forwarded.cookies).toEqual({});
    expect(withheldOf(exclude, forwarded.droppedUnlisted).droppedUnlisted).toEqual({
      headers: false,
      cookies: true,
    });
  });
});
