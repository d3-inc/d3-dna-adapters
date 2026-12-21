import type { LiftRule } from '../types';
import { matchesRequest, type RequestFacts } from './local-rules';
import { MCP_BODY_MAX_BYTES } from './mcp';

export const LIFTED_VALUE_MAX_LENGTH = 256;

const PRINTABLE = /^[\x20-\x7e]+$/;

/**
 * The values each matching lift reads from a JSON body, by `as`. Only a scalar under its cap travels; anything
 * else, a body too large or not JSON, leaves the name out, and the worker decides without it.
 */
export function liftedValues(
  lift: readonly LiftRule[],
  facts: RequestFacts,
  contentType: string | null,
  body: ArrayBuffer
): Record<string, string> {
  const wanted = lift.filter((rule) => matchesRequest(rule.match, facts));
  if (wanted.length === 0 || !isJsonType(contentType)) return {};

  const document = parseJsonBody(body);
  if (document === undefined) return {};

  const lifted: Record<string, string> = {};
  for (const rule of wanted) {
    const value = liftableValue(readPointer(document, rule.pointer));
    if (value !== null) lifted[rule.as] = value;
  }

  return lifted;
}

function parseJsonBody(body: ArrayBuffer): unknown {
  if (body.byteLength === 0 || body.byteLength > MCP_BODY_MAX_BYTES) return undefined;

  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
}

/** RFC 6901, read only. A missing member, an index past the end or `-` reads as undefined. */
export function readPointer(document: unknown, pointer: string): unknown {
  let node = document;
  for (const token of pointer.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(node)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return undefined;

      node = node[Number(key)];
    } else if (node !== null && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, key)) {
      node = (node as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }

  return node;
}

function liftableValue(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : typeof value === 'boolean'
          ? String(value)
          : null;
  return text !== null && text.length <= LIFTED_VALUE_MAX_LENGTH && PRINTABLE.test(text) ? text : null;
}

function isJsonType(contentType: string | null): boolean {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}
