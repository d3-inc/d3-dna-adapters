import type { HtmlTag, JsonPatchOp } from '../types';
import { concat, passThrough, readUpTo, REPRESENTATION_HEADERS } from './bounded-body';

/** A body larger than this is never read into memory to edit; it passes as the origin sent it. */
export const EDIT_BODY_MAX_BYTES = 4 * 1_048_576;

/** Only a script DNA serves may be added to a page. */
export const SCRIPT_SOURCE_PREFIX = '/.well-known/d3/';

/**
 * Whether a response may have its body edited: a whole 200, not a range, not marked `no-transform`, not for a
 * `HEAD`. `decoded` is false where the body still carries its `Content-Encoding`, which no edit can read.
 */
export function editableBody(response: Response, method: string, decoded: boolean): boolean {
  if (response.status !== 200 || method === 'HEAD') return false;

  if (response.headers.has('content-range')) return false;

  if (/(^|,)\s*no-transform\s*(,|$)/i.test(response.headers.get('cache-control') ?? '')) return false;

  const encoding = (response.headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
  return decoded || encoding === 'identity';
}

/** The headers of an edited response: the origin's, without those that described its bytes. */
export function editedHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  for (const name of REPRESENTATION_HEADERS) headers.delete(name);
  return headers;
}

/**
 * The whole body as text and as the bytes it came in, or a stream that replays it untouched when it is past the cap
 * or not UTF-8.
 */
export async function readEditableText(
  response: Response
): Promise<
  { text: string; bytes: Uint8Array<ArrayBuffer> } | { untouched: ReadableStream<Uint8Array> | null }
> {
  const declared = Number(response.headers.get('content-length'));
  if (response.body === null || (Number.isFinite(declared) && declared > EDIT_BODY_MAX_BYTES)) {
    return { untouched: response.body };
  }

  const read = await readUpTo(response.body, EDIT_BODY_MAX_BYTES);
  if (read.rest !== null) return { untouched: passThrough(read) };

  const bytes = concat(read.chunks, read.bytes);
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes), bytes };
  } catch {
    return { untouched: passThrough({ chunks: [bytes], bytes: bytes.byteLength, rest: null }) };
  }
}

/** RFC 6902 `add`, `replace` and `remove`, all or nothing: null when any operation cannot apply. */
export function applyJsonPatch(document: unknown, ops: readonly JsonPatchOp[]): unknown {
  let doc: unknown = structuredClone(document);
  for (const op of ops) {
    const next = applyOne(doc, op);
    if (next === undefined) return null;

    doc = next.value;
  }

  return doc;
}

function applyOne(doc: unknown, op: JsonPatchOp): { value: unknown } | undefined {
  const tokens = op.path === '' ? [] : op.path.slice(1).split('/').map(unescapeToken);
  if (tokens.length === 0) {
    if (op.op === 'remove') return undefined;

    return { value: structuredClone(op.value) };
  }

  const parent = walk(doc, tokens.slice(0, -1));
  const key = tokens[tokens.length - 1];
  if (Array.isArray(parent)) {
    const index = key === '-' && op.op === 'add' ? parent.length : arrayIndex(key);
    const inRange =
      op.op === 'add' ? index !== null && index <= parent.length : index !== null && index < parent.length;
    if (index === null || !inRange) return undefined;

    if (op.op === 'add') parent.splice(index, 0, structuredClone(op.value));
    else if (op.op === 'replace') parent[index] = structuredClone(op.value);
    else parent.splice(index, 1);
    return { value: doc };
  }

  if (!isObject(parent)) return undefined;

  const has = Object.prototype.hasOwnProperty.call(parent, key);
  if (op.op !== 'add' && !has) return undefined;

  if (op.op === 'remove') delete parent[key];
  else parent[key] = structuredClone(op.value);
  return { value: doc };
}

function walk(doc: unknown, tokens: string[]): unknown {
  let node = doc;
  for (const token of tokens) {
    if (Array.isArray(node)) {
      const index = arrayIndex(token);
      if (index === null || index >= node.length) return undefined;

      node = node[index];
    } else if (isObject(node) && Object.prototype.hasOwnProperty.call(node, token)) {
      node = node[token];
    } else {
      return undefined;
    }
  }

  return node;
}

function arrayIndex(token: string): number | null {
  return /^(0|[1-9][0-9]*)$/.test(token) ? Number(token) : null;
}

function unescapeToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One tag from the closed list, rendered with every value escaped; a JSON block can never close its own script. */
export function renderTag(tag: HtmlTag): string {
  const attrs = Object.entries(tag.attrs ?? {})
    .map(([name, value]) => (value === '' ? ` ${name}` : ` ${name}="${escapeAttribute(value)}"`))
    .join('');
  switch (tag.tag) {
    case 'script':
      return `<script${attrs}></script>`;
    case 'json':
      return `<script type="application/ld+json"${attrs}>${escapeJsonForScript(tag.json)}</script>`;
    default:
      return `<${tag.tag}${attrs}>`;
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}
