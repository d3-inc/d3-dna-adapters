import { describe, expect, it } from 'vitest';
import { readCheckBody } from './check-body';
import { EXAMPLE_CHECK_BODY, exampleCheckBody } from './fixtures';

const read = (text: string) => readCheckBody(JSON.parse(text));

describe('readCheckBody', () => {
  it('reads the real answer for example.com', () => {
    expect(read(EXAMPLE_CHECK_BODY)).toEqual({
      domain: 'example.com',
      checkedAt: '2026-12-14T14:05:54.377Z',
      cached: false,
      readiness: {
        ready: false,
        score: 80,
        checks: [
          { id: 'rules', state: 'pass', reason: null },
          { id: 'reach', state: 'pass', reason: null },
          { id: 'find', state: 'fail', reason: 'no_sitemap' },
          { id: 'read', state: 'pass', reason: null },
        ],
      },
    });
  });

  it('keeps blockedAgents', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks[0] = {
        id: 'rules',
        state: 'fail',
        reason: 'robots_blocks_agents',
        blockedAgents: ['GPTBot'],
      };
    });
    expect(read(body)?.readiness.checks[0].blockedAgents).toEqual(['GPTBot']);
  });

  it('reads a check id, state and reason it does not know', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks.push({ id: 'pay', state: 'unknown', reason: 'brand_new_code' });
    });
    expect(read(body)?.readiness.checks.at(-1)).toEqual({
      id: 'pay',
      state: 'unknown',
      reason: 'brand_new_code',
    });
  });

  it.each([
    ['no readiness', (b: Record<string, unknown>) => delete b.readiness],
    ['a string score', (b: { readiness: Record<string, unknown> }) => (b.readiness.score = '80')],
    ['checks not a list', (b: { readiness: Record<string, unknown> }) => (b.readiness.checks = {})],
    [
      'a check with no state',
      (b: { readiness: { checks: Record<string, unknown>[] } }) => delete b.readiness.checks[0].state,
    ],
    ['no checkedAt', (b: Record<string, unknown>) => delete b.checkedAt],
  ])('refuses a body with %s', (_, change) => {
    const body = JSON.parse(EXAMPLE_CHECK_BODY);
    change(body);
    expect(readCheckBody(body)).toBeNull();
  });

  it('refuses a body that is not an object', () => {
    expect(readCheckBody([])).toBeNull();
    expect(readCheckBody('x')).toBeNull();
    expect(readCheckBody(null)).toBeNull();
  });
});
