import http from 'node:http';
import https from 'node:https';

/** An idle connection was measured alive at 50 s. An older one may be gone without a word, and would cost a timeout. */
export const REUSE_WITHIN_MS = 50_000;

const CLOSED_BY_THE_OTHER_SIDE: ReadonlySet<string | undefined> = new Set(['ECONNRESET', 'EPIPE']);
const BODYLESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

export interface KeepAliveFetchOptions {
  now?: () => number;
  reuseWithinMs?: number;
}

class StaleConnectionError extends Error {
  constructor(cause: Error) {
    super('the kept connection was already closed', { cause });
  }
}

function headersOf(message: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(message.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }

  return headers;
}

function send(url: URL, init: RequestInit, agent: http.Agent): Promise<Response> {
  return new Promise((resolve, reject) => {
    const body = typeof init.body === 'string' ? Buffer.from(init.body) : undefined;
    const headers = Object.fromEntries(new Headers(init.headers));
    if (body !== undefined) headers['content-length'] = String(body.byteLength);

    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      { method: init.method ?? 'GET', headers, agent, signal: init.signal ?? undefined },
      (message) => {
        const chunks: Buffer[] = [];
        message.on('data', (chunk: Buffer) => chunks.push(chunk));
        message.on('error', reject);
        message.on('end', () => {
          const status = message.statusCode ?? 502;
          const content = BODYLESS_STATUSES.has(status) ? null : new Uint8Array(Buffer.concat(chunks));
          resolve(new Response(content, { status, headers: headersOf(message) }));
        });
      }
    );
    request.on('error', (err: NodeJS.ErrnoException) => {
      const stale = request.reusedSocket && CLOSED_BY_THE_OTHER_SIDE.has(err.code);
      reject(stale ? new StaleConnectionError(err) : err);
    });
    request.end(body);
  });
}

/**
 * A `fetch` for the decision call that keeps its connection between runs. Node's own closes one after 4 s idle,
 * and a new TLS handshake at 128 MB takes most of the decision's budget.
 *
 * A call that finds its kept connection already closed is sent once more on a new one, so a call that may only be
 * sent once must not use this. It takes a string body or none.
 */
export function createKeepAliveFetch(options: KeepAliveFetchOptions = {}): typeof fetch {
  const now = options.now ?? Date.now;
  const reuseWithinMs = options.reuseWithinMs ?? REUSE_WITHIN_MS;
  const agents = {
    'https:': new https.Agent({ keepAlive: true }),
    'http:': new http.Agent({ keepAlive: true }),
  };
  let lastUsedAt = now();

  return async function keepAliveFetch(input, init = {}) {
    const url = new URL(input instanceof Request ? input.url : input);
    const agent = url.protocol === 'https:' ? agents['https:'] : agents['http:'];
    if (now() - lastUsedAt > reuseWithinMs) agent.destroy();

    try {
      return await send(url, init, agent);
    } catch (err) {
      if (!(err instanceof StaleConnectionError)) throw err;

      agent.destroy();
      return await send(url, init, agent);
    } finally {
      lastUsedAt = now();
    }
  };
}

const keepAliveFetch = createKeepAliveFetch();

/** A payment may settle on arrival, so it never takes the path that can send a call twice. */
export function decisionFetchFor(paying: boolean): typeof fetch {
  return paying ? fetch : keepAliveFetch;
}
