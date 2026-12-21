import { describe, expect, it } from 'vitest';
import type { LiftRule } from '../types';
import vectors from '../vectors/lift.json';
import { NO_EXCLUSIONS } from './forward-all';
import { readPointer } from './json-pointer';
import { liftedValues } from './lift';
import { requestFacts } from './local-rules';
import { MCP_BODY_MAX_BYTES } from './mcp';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;

const TOOL: LiftRule = {
  match: { path: { op: 'exact', value: '/mcp' } },
  pointer: '/params/name',
  as: 'mcp.tool',
};

function liftFrom(url: string, body: ArrayBuffer, contentType: string | null = 'application/json') {
  const facts = requestFacts(new Request(url, { method: 'POST' }), NO_EXCLUSIONS);
  return liftedValues([TOOL], facts, contentType, body);
}

describe('liftedValues: the shared vectors', () => {
  for (const vector of vectors.cases) {
    it(vector.name, () => {
      const rule: LiftRule = {
        match: { path: { op: 'exact', value: '/a' } },
        pointer: vector.pointer,
        as: 'x',
      };
      const facts = requestFacts(new Request('https://ai.d3.com/a', { method: 'POST' }), NO_EXCLUSIONS);
      const body = 'raw' in vector ? new TextEncoder().encode(vector.raw).buffer : encode(vector.body);
      const lifted = liftedValues([rule], facts, 'application/json', body as ArrayBuffer);

      expect(lifted.x ?? null).toBe(vector.expect);
    });
  }
});

describe('liftedValues', () => {
  const call = encode({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'search' } });

  it('reads a value on a path the lift names', () => {
    expect(liftFrom('https://ai.d3.com/mcp', call)).toEqual({ 'mcp.tool': 'search' });
  });

  it('reads nothing on another path', () => {
    expect(liftFrom('https://ai.d3.com/other', call)).toEqual({});
  });

  it('reads only a JSON body', () => {
    expect(liftFrom('https://ai.d3.com/mcp', call, 'text/plain')).toEqual({});
    expect(liftFrom('https://ai.d3.com/mcp', call, 'application/vnd.api+json; charset=utf-8')).toEqual({
      'mcp.tool': 'search',
    });
  });

  it('reads nothing from a body over the cap or that is not JSON', () => {
    const large = new TextEncoder().encode(
      JSON.stringify({ params: { name: 'search', pad: 'x'.repeat(MCP_BODY_MAX_BYTES) } })
    ).buffer as ArrayBuffer;

    expect(liftFrom('https://ai.d3.com/mcp', large)).toEqual({});
    expect(
      liftFrom('https://ai.d3.com/mcp', new TextEncoder().encode('{"params":').buffer as ArrayBuffer)
    ).toEqual({});
  });
});

describe('readPointer', () => {
  it('reads RFC 6901 escapes in order, so ~01 is ~1 and not /', () => {
    expect(readPointer({ '~1': 'tilde-one', '/': 'slash' }, '/~01')).toBe('tilde-one');
  });
});
