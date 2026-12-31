import type { RequestPayload } from '../types';
import type { AdapterSettings } from './adapter-settings';
import { MCP_METHOD_HEADER, MCP_NAME_HEADER } from './forwarding.constants';
import { readMcpRelayBody } from './mcp-response';
import { mediaTypeOf } from './media-type';

export const SITE_MCP_PATH = '/.well-known/d3/mcp';

// A status call can spend 25 seconds waiting for the reader.
const RELAY_TIMEOUT_MS = 30_000;

const MCP_HEADERS = ['content-type', 'mcp-session-id', 'mcp-protocol-version'];
const READER_AUTHORIZATION = 'x-d3-reader-authorization';
// The 256-character limit includes the nine-character prefix.
const READER_TOKEN = /^d3pay_at_[A-Za-z0-9_-]{1,247}$/;

interface SiteMcpRelay {
  url: string;
  bearer: string;
  excluded: readonly string[];
}

export function siteMcpRelay({ endpoint, apiKey, exclude }: AdapterSettings): SiteMcpRelay | null {
  if (!endpoint || !apiKey || MCP_HEADERS.some((name) => exclude.headers.includes(name))) return null;

  try {
    const url = new URL('/v1/site-mcp', endpoint);
    if (url.protocol !== 'https:' || url.username || url.password) return null;

    return { url: url.href, bearer: apiKey, excluded: exclude.headers };
  } catch {
    return null;
  }
}

export function isSiteMcpOrigin(url: URL): boolean {
  return url.protocol === 'https:' && url.port === '';
}

function allowsReaderAuthorization(excluded: readonly string[]): boolean {
  return !excluded.includes('authorization') && !excluded.includes(READER_AUTHORIZATION);
}

export function addSiteMcpCapabilities(payload: RequestPayload, url: URL, relay: SiteMcpRelay | null): void {
  if (!relay || !isSiteMcpOrigin(url)) return;

  payload.supportsSiteMcp = true;
  if (allowsReaderAuthorization(relay.excluded)) payload.supportsSiteMcpOAuth = true;
}

interface RelayOptions {
  ip?: string;
  ipHeader: 'cf-connecting-ip' | 'x-real-ip';
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function readerAuthorization(request: Request, excluded: readonly string[]): string | null {
  if (!allowsReaderAuthorization(excluded)) return null;

  const authorization = request.headers.get('authorization');
  if (!authorization || new URL(request.url).pathname !== SITE_MCP_PATH) return null;

  const token = /^Bearer +(\S+)$/i.exec(authorization)?.[1];
  if (!token || !READER_TOKEN.test(token)) return null;

  return `Bearer ${token}`;
}

function relayHeaders(
  request: Request,
  host: string,
  relay: SiteMcpRelay,
  { ip, ipHeader }: RelayOptions
): Headers {
  const headers = new Headers({ authorization: `Bearer ${relay.bearer}`, 'x-d3-site-host': host });
  for (const name of [...MCP_HEADERS, MCP_METHOD_HEADER, MCP_NAME_HEADER, 'accept', 'user-agent']) {
    const value = request.headers.get(name);
    if (value === null || relay.excluded.includes(name)) continue;

    headers.set(name, value);
  }

  const reader = readerAuthorization(request, relay.excluded);
  if (reader) headers.set(READER_AUTHORIZATION, reader);

  if (ip && !relay.excluded.includes(ipHeader)) headers.set('x-d3-real-ip', ip);
  return headers;
}

function empty(status: number): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (status === 405) headers.set('allow', 'POST, DELETE');
  return new Response(null, { status, headers });
}

function discardRelayResponse(response: Response, status: number): Response {
  void response.body?.cancel().catch(() => undefined);
  return empty(status);
}

function readerChallenge(response: Response): string | null {
  if (response.status !== 401 && response.status !== 403) return null;

  if (response.headers.get('x-d3-reader-challenge') !== '1') return null;

  const challenge = response.headers.get('www-authenticate');
  return challenge && /^Bearer +\S/i.test(challenge) ? challenge : null;
}

async function siteMcpResponse(response: Response): Promise<Response> {
  const { status } = response;
  if (status === 202 || status === 204) return discardRelayResponse(response, status);

  const challenge = readerChallenge(response);
  if (challenge) {
    const reply = discardRelayResponse(response, status);
    reply.headers.set('www-authenticate', challenge);
    return reply;
  }

  // A redirect, login page or adapter auth error must never become a response on the site's origin.
  const type = mediaTypeOf(response.headers.get('content-type'));
  if (!response.body || type !== 'application/json' || ![200, 400, 404, 413, 415, 429].includes(status)) {
    return discardRelayResponse(response, status === 404 ? 404 : 503);
  }

  const body = await readMcpRelayBody(response.body);
  if (body === null) return empty(503);

  const headers = new Headers({
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  for (const name of ['mcp-session-id', 'mcp-protocol-version', 'retry-after']) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  return new Response(body, { status, headers });
}

export async function serveSiteMcp(
  request: Request,
  url: URL,
  relay: SiteMcpRelay | null,
  options: RelayOptions
): Promise<Response> {
  const origin = request.headers.get('origin');
  if (!isSiteMcpOrigin(url) || (origin !== null && origin !== url.origin)) return empty(403);

  if (!relay) return empty(404);

  if (request.method !== 'POST' && request.method !== 'DELETE') return empty(405);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? RELAY_TIMEOUT_MS);
  try {
    const init = {
      method: request.method,
      headers: relayHeaders(request, url.hostname, relay, options),
      body: request.method === 'POST' ? request.body : null,
      duplex: 'half',
      redirect: 'manual',
      signal: controller.signal,
    } as const;
    const response = await (options.fetchImpl ?? fetch)(relay.url, init);
    return await siteMcpResponse(response);
  } catch {
    return empty(503);
  } finally {
    clearTimeout(timer);
  }
}
