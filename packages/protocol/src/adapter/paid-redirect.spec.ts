import { describe, expect, it } from 'vitest';
import { followsSamePageRedirect, isSamePayPage, parsedUrl, samePageRedirectTarget } from './paid-redirect';

const PAGE = 'https://site.example/cities/sf';

function redirect(status: number, location: string | null, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: location === null ? headers : { ...headers, location } });
}

describe('followsSamePageRedirect', () => {
  const MARKED = { headers: { 'payment-receipt': 'e30=' }, followSamePageRedirect: true } as const;

  it('is true for a GET or HEAD on a pass the worker marked', () => {
    expect(followsSamePageRedirect('GET', MARKED)).toBe(true);
    expect(followsSamePageRedirect('HEAD', MARKED)).toBe(true);
  });

  it('is false for any other method, so a POST is fetched as it came', () => {
    expect(followsSamePageRedirect('POST', MARKED)).toBe(false);
    expect(followsSamePageRedirect('OPTIONS', MARKED)).toBe(false);
  });

  it('is false on a pass with a receipt the worker did not mark', () => {
    expect(followsSamePageRedirect('GET', { headers: { 'payment-receipt': 'e30=' } })).toBe(false);
  });

  it('is false on a built answer, even a marked one', () => {
    expect(followsSamePageRedirect('GET', { status: 402, followSamePageRedirect: true })).toBe(false);
  });

  it('is false with no payment at all', () => {
    expect(followsSamePageRedirect('GET', undefined)).toBe(false);
  });
});

describe('isSamePayPage', () => {
  const same = (a: string, b: string) => isSamePayPage(new URL(a), new URL(b));

  it('counts a page and its trailing-slash address as one page, both ways', () => {
    expect(same(PAGE, `${PAGE}/`)).toBe(true);
    expect(same(`${PAGE}/`, PAGE)).toBe(true);
    expect(same(PAGE, PAGE)).toBe(true);
  });

  it('counts the bare host and the root as one page', () => {
    expect(same('https://site.example', 'https://site.example/')).toBe(true);
  });

  it('refuses another path', () => {
    expect(same(PAGE, 'https://site.example/cities/la')).toBe(false);
    expect(same(PAGE, 'https://site.example/cities/sf/more')).toBe(false);
  });

  it('refuses a second trailing slash, at the root too', () => {
    expect(same(PAGE, `${PAGE}//`)).toBe(false);
    expect(same(`${PAGE}/`, `${PAGE}//`)).toBe(false);
    expect(same('https://site.example/', 'https://site.example//')).toBe(false);
  });

  it('refuses a path that differs by more than its last slash', () => {
    expect(same('https://site.example/cities/sf', 'https://site.example/cities/sf/index.html')).toBe(false);
    expect(same('https://site.example/cities/sf', 'https://site.example/Cities/sf/')).toBe(false);
    expect(same('https://site.example/a%2Fb', 'https://site.example/a/b/')).toBe(false);
  });

  it('refuses another host, scheme or port', () => {
    expect(same(PAGE, 'https://www.site.example/cities/sf/')).toBe(false);
    expect(same(PAGE, 'http://site.example/cities/sf/')).toBe(false);
    expect(same(PAGE, 'https://site.example:8443/cities/sf/')).toBe(false);
  });

  it('refuses another query', () => {
    expect(same(`${PAGE}?a=1`, `${PAGE}/?a=2`)).toBe(false);
    expect(same(`${PAGE}?a=1`, `${PAGE}/`)).toBe(false);
  });
});

describe('samePageRedirectTarget', () => {
  const get = (url = PAGE, method = 'GET') => new Request(url, { method });

  it.each([301, 302, 303, 307, 308])('follows a %i to the same page', (status) => {
    expect(samePageRedirectTarget(get(), redirect(status, `${PAGE}/`))?.href).toBe(`${PAGE}/`);
  });

  it('resolves a relative Location against the request', () => {
    expect(samePageRedirectTarget(get(), redirect(307, '/cities/sf/'))?.href).toBe(`${PAGE}/`);
  });

  it('keeps the query on the followed address', () => {
    expect(samePageRedirectTarget(get(`${PAGE}?a=1`), redirect(307, '/cities/sf/?a=1'))?.href).toBe(
      `${PAGE}/?a=1`
    );
  });

  it('follows a HEAD', () => {
    expect(samePageRedirectTarget(get(PAGE, 'HEAD'), redirect(307, `${PAGE}/`))).not.toBeNull();
  });

  it('refuses a method other than GET or HEAD', () => {
    expect(samePageRedirectTarget(get(PAGE, 'POST'), redirect(307, `${PAGE}/`))).toBeNull();
  });

  it('refuses an answer that is not a redirect', () => {
    expect(samePageRedirectTarget(get(), new Response('page', { status: 200 }))).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(304, `${PAGE}/`))).toBeNull();
  });

  it('refuses a redirect without a usable Location', () => {
    expect(samePageRedirectTarget(get(), redirect(307, null))).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(307, 'http://[bad'))).toBeNull();
  });

  it('refuses a redirect to another page, host or query', () => {
    expect(samePageRedirectTarget(get(), redirect(307, '/cities/la/'))).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(301, 'https://www.site.example/cities/sf/'))).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(307, '/cities/sf/?ref=x'))).toBeNull();
  });

  it('drops a fragment from the followed address', () => {
    expect(samePageRedirectTarget(get(), redirect(307, '/cities/sf/#map'))?.href).toBe(`${PAGE}/`);
  });

  it('follows to the address without the slash', () => {
    expect(samePageRedirectTarget(get(`${PAGE}/`), redirect(308, '/cities/sf'))?.href).toBe(PAGE);
  });

  it('refuses a redirect that sets a cookie', () => {
    expect(
      samePageRedirectTarget(get(), redirect(307, `${PAGE}/`, { 'set-cookie': 'route=b; Path=/' }))
    ).toBeNull();
  });

  it('refuses a Location with user information', () => {
    expect(
      samePageRedirectTarget(get(), redirect(307, 'https://user:pw@site.example/cities/sf/'))
    ).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(307, 'https://user@site.example/cities/sf/'))).toBeNull();
  });

  it('refuses a network-path or backslash Location that leaves the host', () => {
    expect(samePageRedirectTarget(get(), redirect(307, '//evil.example/cities/sf/'))).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(307, '/\\evil.example/cities/sf/'))).toBeNull();
  });

  it('refuses a dot-segment Location that resolves to another page', () => {
    expect(samePageRedirectTarget(get(), redirect(307, '/cities/sf/../la/'))).toBeNull();
  });

  it('refuses a redirect back to the address it came from', () => {
    expect(samePageRedirectTarget(get(), redirect(307, PAGE))).toBeNull();
    expect(samePageRedirectTarget(get(), redirect(307, `${PAGE}#top`))).toBeNull();
  });
});

describe('parsedUrl', () => {
  it('resolves against the base', () => {
    expect(parsedUrl('login', new URL(`${PAGE}/`))?.href).toBe(`${PAGE}/login`);
  });

  it('is null for an unparseable URL', () => {
    expect(parsedUrl('http://[bad', new URL(PAGE))).toBeNull();
  });
});
