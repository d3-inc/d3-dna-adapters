import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_TIMEOUT_MS, withTemplateTimeout } from './template-timeout.ts';

const WRANGLER_TOML = readFileSync(new URL('../../cloudflare-worker/wrangler.toml', import.meta.url), 'utf8');

describe('withTemplateTimeout', () => {
  it('is the budget the worker template deploys with', () => {
    expect(WRANGLER_TOML).toMatch(new RegExp(`^DNA_TIMEOUT_MS = "${TEMPLATE_TIMEOUT_MS}"$`, 'm'));
  });

  it('gives an install that set no budget the template one, keeping every other binding', () => {
    const env = { DNA_API_KEY: 'k', DNA_FAIL_MODE: 'closed' };
    expect(withTemplateTimeout(env)).toEqual({
      DNA_API_KEY: 'k',
      DNA_FAIL_MODE: 'closed',
      DNA_TIMEOUT_MS: TEMPLATE_TIMEOUT_MS,
    });
  });

  it('reads an empty budget as unset, as the adapter does', () => {
    expect(withTemplateTimeout({ DNA_TIMEOUT_MS: '' }).DNA_TIMEOUT_MS).toBe(TEMPLATE_TIMEOUT_MS);
  });

  it.each([
    ['zero', { DNA_TIMEOUT_MS: '0' }],
    ['negative', { DNA_TIMEOUT_MS: '-1' }],
    ['not a number', { DNA_TIMEOUT_MS: '500ms' }],
    ['blank', { POLICY_TIMEOUT_MS: ' ' }],
    ['a binding that is not text', { DNA_TIMEOUT_MS: { ms: 3000 } }],
    [
      'unusable, with a usable legacy one the adapter never reads',
      { DNA_TIMEOUT_MS: '500ms', POLICY_TIMEOUT_MS: '3000' },
    ],
  ])(
    'gives the template budget in place of one the adapter cannot use: %s',
    (_kind, env: Record<string, unknown>) => {
      expect(withTemplateTimeout(env).DNA_TIMEOUT_MS).toBe(TEMPLATE_TIMEOUT_MS);
    }
  );

  it.each([
    ['DNA_TIMEOUT_MS', '3000'],
    ['POLICY_TIMEOUT_MS', '3000'],
    ['DNA_TIMEOUT_MS', 3000],
  ])('keeps a budget set in %s (%o)', (name, value) => {
    const env = { [name]: value };
    expect(withTemplateTimeout(env)).toBe(env);
  });
});
