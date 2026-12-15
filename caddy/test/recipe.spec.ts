import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORWARD_AUTH_SET_COOKIE_HEADERS } from '../../packages/protocol/src/adapter/payment-response.ts';

const recipe = readFileSync(new URL('../dna.caddy', import.meta.url), 'utf8').toLowerCase();

describe('caddy/dna.caddy', () => {
  it.each(FORWARD_AUTH_SET_COOKIE_HEADERS)("reads %s off DNA's answer, never off the request", (name) => {
    expect(recipe).toContain(`{rp.header.${name}}`);
    expect(recipe).not.toContain(`{http.request.header.${name}}`);
  });

  const draws = [...recipe.matchAll(/^\t\t\t(0\.\d+) ([0-9a-f]{8})-$/gm)];

  it('draws at ten rates, each 1/n', () => {
    expect(draws).toHaveLength(10);
    for (const [, rate] of draws) expect(Number.isInteger(1 / Number(rate))).toBe(true);
  });

  it.each(draws.map(([, rate, hex]) => [rate, hex]))('draws %s below rate × 2^32 (%s)', (rate, hex) => {
    expect(parseInt(hex, 16)).toBe(Math.round(Number(rate) * 2 ** 32));
  });
});
