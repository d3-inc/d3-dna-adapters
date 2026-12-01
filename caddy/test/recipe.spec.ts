import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORWARD_AUTH_SET_COOKIE_HEADERS } from '../../packages/protocol/src/adapter/payment-response.ts';

const recipe = readFileSync(new URL('../dna.caddy', import.meta.url), 'utf8').toLowerCase();

describe('caddy/dna.caddy', () => {
  it.each(FORWARD_AUTH_SET_COOKIE_HEADERS)("reads %s off DNA's answer, never off the request", (name) => {
    expect(recipe).toContain(`{rp.header.${name}}`);
    expect(recipe).not.toContain(`{http.request.header.${name}}`);
  });
});
