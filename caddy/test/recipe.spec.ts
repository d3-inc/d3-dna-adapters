import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORWARD_AUTH_SET_COOKIE_HEADERS } from '../../packages/protocol/src/adapter/payment-response.ts';

const recipe = readFileSync(new URL('../dna.caddy', import.meta.url), 'utf8').toLowerCase();

describe('caddy/dna.caddy', () => {
  it.each(FORWARD_AUTH_SET_COOKIE_HEADERS)("reads %s off DNA's answer, never off the request", (name) => {
    expect(recipe).toContain(`{rp.header.${name}}`);
    expect(recipe).not.toContain(`{http.request.header.${name}}`);
  });

  it("strips a visitor settlement id in both spellings before it sets DNA's", () => {
    const strip = ['request_header -x-d3-settlement', 'request_header -x_d3_settlement'].map((line) =>
      recipe.indexOf(line)
    );
    const set = recipe.indexOf('request_header @settled x-d3-settlement {vars.d3_settlement}');
    expect(strip.every((at) => at >= 0)).toBe(true);
    expect(set).toBeGreaterThan(Math.max(...strip));
  });

  it("strips a visitor stamp in both spellings before it sets DNA's", () => {
    const strip = ['request_header -x-d3-stamp', 'request_header -x_d3_stamp'].map((line) =>
      recipe.indexOf(line)
    );
    const set = recipe.indexOf('request_header @stamped x-d3-stamp {vars.d3_stamp}');
    expect(strip.every((at) => at >= 0)).toBe(true);
    expect(set).toBeGreaterThan(Math.max(...strip));
  });

  it("reads the stamp off DNA's answer, only a compact token of at most 2048 characters", () => {
    expect(recipe).toContain('d3_stamp {rp.header.x-d3-stamp}');
    expect(recipe).not.toContain('{http.request.header.x-d3-stamp}');
    expect(recipe).toContain("matches('^[a-za-z0-9._-]{1,1000}[a-za-z0-9._-]{0,1000}[a-za-z0-9._-]{0,48}$')");
  });

  it("reads the settlement id off DNA's answer, only a plain id of at most 128 characters", () => {
    expect(recipe).toContain('d3_settlement {rp.header.x-d3-settlement}');
    expect(recipe).not.toContain('{http.request.header.x-d3-settlement}');
    expect(recipe).toContain("matches('^[a-za-z0-9._:-]{1,128}$')");
  });
});
