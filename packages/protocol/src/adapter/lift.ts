import type { LiftRule } from '../types';
import { readPointer } from './json-pointer';
import { matchesRequest, type RequestFacts } from './local-rules';
import { MCP_BODY_MAX_BYTES } from './mcp';
import { isJsonContentType } from './media-type';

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
  if (wanted.length === 0 || !isJsonContentType(contentType)) return {};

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
