import { describe, expect, it, vi } from 'vitest';
import type { EdgeMode, StepResult } from '../types';
import { uniformResults } from './plan';
import { runRequestRelay, type RequestRelayTurn } from './request-relay';

const APPLIED = uniformResults('request', 2, 'applied');

function turnWith(overrides: Partial<RequestRelayTurn> = {}) {
  const built: { mode: EdgeMode; response: Response; results: StepResult[] }[] = [];
  const turn: RequestRelayTurn = {
    relay: { to: 'markdown', must: false, index: 1 },
    method: 'GET',
    results: APPLIED,
    responseSteps: 1,
    payment: undefined,
    relayInstead: async () => null,
    serveOrigin: async () => new Response('origin'),
    answerBuilt: (mode, response, results) => {
      built.push({ mode, response, results });
      return response;
    },
    answerRelayed: (response) => response,
    ...overrides,
  };
  return { turn, built };
}

describe('runRequestRelay', () => {
  it('serves the relay, with the receipt and the step applied', async () => {
    const answerRelayed = vi.fn((response: Response, _results: StepResult[]) => response);
    const { turn } = turnWith({
      relayInstead: async () => new Response('relayed'),
      payment: { headers: { 'payment-response': 'r' } },
      answerRelayed,
    });

    const run = await runRequestRelay(turn);

    expect('answer' in run && (await run.answer.text())).toBe('relayed');
    expect(answerRelayed.mock.calls[0][0].headers.get('payment-response')).toBe('r');
    expect(answerRelayed.mock.calls[0][1]).toEqual([
      { phase: 'request', index: 0, outcome: 'applied' },
      { phase: 'request', index: 1, outcome: 'applied' },
      { phase: 'response', index: 0, outcome: 'skipped' },
    ]);
  });

  it('goes on to the origin with the step unsupported when the build cannot relay', async () => {
    const { turn } = turnWith({ relayInstead: undefined });

    expect(await runRequestRelay(turn)).toEqual({
      results: [
        { phase: 'request', index: 0, outcome: 'applied' },
        { phase: 'request', index: 1, outcome: 'unsupported' },
      ],
    });
  });

  it('answers 502 step_unavailable for a must relay the build cannot run', async () => {
    const { turn, built } = turnWith({ relayInstead: undefined, relay: { to: 'x', must: true, index: 1 } });

    const run = await runRequestRelay(turn);

    expect('answer' in run && (await run.answer.json())).toEqual({ error: 'step_unavailable' });
    expect(built[0].mode).toBe('fail-closed');
    expect(built[0].results[1].outcome).toBe('unsupported');
  });

  it('answers 502 step_unavailable for a must relay not served, whatever onFail allows', async () => {
    const serveOrigin = vi.fn(async () => new Response('origin'));
    const { turn, built } = turnWith({
      relay: { to: 'x', must: true, onFail: 'origin', index: 1 },
      serveOrigin,
    });

    const run = await runRequestRelay(turn);

    expect('answer' in run && run.answer.status).toBe(502);
    expect(built[0].results[1].outcome).toBe('failed');
    expect(serveOrigin).not.toHaveBeenCalled();
  });

  it('answers 502 relay_unavailable when the relay fails and the origin may not take the request', async () => {
    for (const [method, onFail] of [
      ['POST', 'origin'],
      ['GET', undefined],
    ] as const) {
      const serveOrigin = vi.fn(async () => new Response('origin'));
      const { turn } = turnWith({
        method,
        relay: { to: 'x', must: false, index: 1, ...(onFail ? { onFail } : {}) },
        serveOrigin,
      });

      const run = await runRequestRelay(turn);

      expect('answer' in run && (await run.answer.json())).toEqual({ error: 'relay_unavailable' });
      expect(serveOrigin).not.toHaveBeenCalled();
    }
  });

  it('falls back to the origin for a bodiless request whose step allows it, the step failed', async () => {
    const serveOrigin = vi.fn(async (_results: StepResult[]) => new Response('origin'));
    const { turn } = turnWith({ relay: { to: 'x', must: false, onFail: 'origin', index: 1 }, serveOrigin });

    const run = await runRequestRelay(turn);

    expect('answer' in run && (await run.answer.text())).toBe('origin');
    expect(serveOrigin.mock.calls[0][0][1]?.outcome).toBe('failed');
  });

  const PAID = { headers: { 'payment-response': 'r' }, setCookies: ['__Host-d3pay=s; Path=/; Secure'] };

  it.each([
    [
      'a must relay the build cannot run',
      { relayInstead: undefined, relay: { to: 'x', must: true, index: 1 } },
    ],
    ['a must relay not served', { relay: { to: 'x', must: true, onFail: 'origin' as const, index: 1 } }],
    [
      'a relay the origin may not take',
      { method: 'POST', relay: { to: 'x', must: false, onFail: 'origin' as const, index: 1 } },
    ],
  ])("carries a settled payment's receipt on the 502 for %s", async (_case, overrides) => {
    const { turn } = turnWith({ payment: PAID, ...overrides });

    const run = await runRequestRelay(turn);

    expect('answer' in run && run.answer.status).toBe(502);
    expect('answer' in run && run.answer.headers.get('payment-response')).toBe('r');
    expect('answer' in run && run.answer.headers.getSetCookie()).toEqual(['__Host-d3pay=s; Path=/; Secure']);
    expect('answer' in run && run.answer.headers.get('x-d3-edge')).toBe('fail-closed');
  });
});
