import type { PaymentInstruction } from '../types';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const FOLLOWED_METHODS = new Set(['GET', 'HEAD']);

export function followsSamePageRedirect(method: string, payment: PaymentInstruction | undefined): boolean {
  return (
    FOLLOWED_METHODS.has(method) && payment?.status === undefined && payment?.followSamePageRedirect === true
  );
}

/** `/page` and `/page/` are one page for pay; any other difference in host, path or query is another page. */
export function isSamePayPage(a: URL, b: URL): boolean {
  return (
    a.origin === b.origin &&
    a.search === b.search &&
    (a.pathname === b.pathname ||
      isTrailingSlashOf(a.pathname, b.pathname) ||
      isTrailingSlashOf(b.pathname, a.pathname))
  );
}

/** A redirect that sets a cookie is left to the client, which would otherwise never receive the cookie. */
export function samePageRedirectTarget(sent: Request, response: Response): URL | null {
  if (!FOLLOWED_METHODS.has(sent.method) || !REDIRECT_STATUSES.has(response.status)) return null;

  const location = response.headers.get('location');
  if (location === null || response.headers.has('set-cookie')) return null;

  const from = new URL(sent.url);
  const to = parsedUrl(location, from);
  if (to === null || to.username !== '' || to.password !== '' || to.pathname === from.pathname) return null;

  to.hash = '';
  return isSamePayPage(from, to) ? to : null;
}

export function parsedUrl(url: string, base: URL): URL | null {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}

function isTrailingSlashOf(path: string, slashed: string): boolean {
  return !path.endsWith('/') && slashed === `${path}/`;
}
