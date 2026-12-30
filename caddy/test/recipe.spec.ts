import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORWARD_AUTH_SET_COOKIE_HEADERS } from '../../packages/protocol/src/adapter/payment-response.ts';
import { NEVER_FORWARDED_HEADERS } from '../../packages/protocol/src/adapter/forwarding.constants.ts';
import { FORWARD_AUTH_SLOTS } from '../../packages/protocol/src/adapter/forward-auth-steps.ts';
import { isProtectedHeader } from '../../packages/protocol/src/adapter/plan.ts';
import { FORWARD_AUTH_RELAY_HEADER } from '../../packages/protocol/src/adapter/relay.ts';

const recipe = readFileSync(new URL('../dna.caddy', import.meta.url), 'utf8').toLowerCase();

describe('caddy/dna.caddy', () => {
  it.each(FORWARD_AUTH_SET_COOKIE_HEADERS)("reads %s off DNA's answer, never off the request", (name) => {
    expect(recipe).toContain(`{rp.header.${name}}`);
    expect(recipe).not.toContain(`{http.request.header.${name}}`);
  });

  it("relays by the service DNA's answer names, never one the request names", () => {
    expect(recipe).toContain(`header ${FORWARD_AUTH_RELAY_HEADER} *`);
    expect(recipe).toContain(`{rp.header.${FORWARD_AUTH_RELAY_HEADER}}`);
    expect(recipe).not.toContain(`{http.request.header.${FORWARD_AUTH_RELAY_HEADER}}`);
  });

  it('drops every header the protocol never forwards from the relay call', () => {
    const relayBlock = recipe.slice(recipe.indexOf('(dna_relay) {'), recipe.indexOf('&(dna) {'));
    const framing = new Set(['connection', 'transfer-encoding', 'content-length', 'host']);

    for (const name of [...NEVER_FORWARDED_HEADERS].filter((n) => !framing.has(n))) {
      expect(relayBlock).toContain(`header_up -${name}\n`);
    }
  });

  it('has every slot the protocol numbers', () => {
    for (const kind of ['append', 'set', 'remove']) {
      const read = recipe.match(new RegExp(`\\{rp\\.header\\.x-d3-${kind}-\\d-name\\}`, 'g'));

      expect(read).toHaveLength(FORWARD_AUTH_SLOTS);
    }
  });

  it('refuses a step on exactly the response headers the protocol protects', () => {
    const listed = /not vars_regexp \{vars\.\{args\[0\]\}_name\} "\(\?i\)\^\(\?:([^"]+)\)\$"/
      .exec(recipe)?.[1]
      .split('|');
    const names = listed?.filter((name) => name !== 'access-control-.*') ?? [];
    const plan = readFileSync(
      new URL('../../packages/protocol/src/adapter/plan.ts', import.meta.url),
      'utf8'
    );
    const constants = readFileSync(
      new URL('../../packages/protocol/src/adapter/forwarding.constants.ts', import.meta.url),
      'utf8'
    );
    const candidates = new Set(
      [...`${plan}${constants}`.matchAll(/'([a-z0-9-]*[a-z0-9])'/g)].map(([, name]) => name)
    );

    expect(listed).toContain('access-control-.*');
    expect(names.every((name) => isProtectedHeader('response', name))).toBe(true);
    expect([...candidates].filter((name) => isProtectedHeader('response', name)).sort()).toEqual(
      names.sort()
    );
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
