import { concat, passThrough, readUpTo, REPRESENTATION_HEADERS } from './bounded-body';

/** A body larger than this is never read into memory to edit; it passes as the origin sent it. */
export const EDIT_BODY_MAX_BYTES = 4 * 1_048_576;

/** Statuses whose answer holds no body, or only part of one. */
const NO_WHOLE_BODY: ReadonlySet<number> = new Set([101, 204, 205, 206, 304]);

/**
 * Whether an answer holds a whole body an adapter may read and change: not for a `HEAD`, not a range, not marked
 * `no-transform`. `decoded` is false where the body still carries its `Content-Encoding`, which no edit can read.
 */
export function editableBody(response: Response, method: string, decoded: boolean): boolean {
  if (NO_WHOLE_BODY.has(response.status) || method === 'HEAD') return false;

  if (response.headers.has('content-range')) return false;

  if (hasCacheDirective(response.headers, ['no-transform'])) return false;

  const encoding = (response.headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
  return decoded || encoding === 'identity';
}

export function hasCacheDirective(headers: Headers, names: readonly string[]): boolean {
  return (headers.get('cache-control') ?? '')
    .split(',')
    .some((directive) => names.includes(directive.split('=')[0].trim().toLowerCase()));
}

/** The headers of an edited response: the origin's, without those that described its bytes. */
export function editedHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of REPRESENTATION_HEADERS) headers.delete(name);
  return headers;
}

/** The whole body, or a stream that replays it untouched when it is past the cap. */
export async function readWholeBody(
  response: Response
): Promise<{ bytes: Uint8Array<ArrayBuffer> } | { untouched: ReadableStream<Uint8Array> | null }> {
  if (response.body === null) return { bytes: new Uint8Array(0) };

  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > EDIT_BODY_MAX_BYTES) return { untouched: response.body };

  const read = await readUpTo(response.body, EDIT_BODY_MAX_BYTES);
  return read.rest === null ? { bytes: concat(read.chunks, read.bytes) } : { untouched: passThrough(read) };
}
